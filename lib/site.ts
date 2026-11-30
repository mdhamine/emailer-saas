import type { Launch } from "./producthunt";
import { env, sleep } from "./util";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// cron.ts imports this to tell "couldn't look it up" apart from real errors.
export class LookupIncomplete extends Error {}

// Launch names that are already a domain (e.g. "distribution.dev") skip the lookup.
const DOMAIN_NAME = /^[a-z0-9][a-z0-9-]*\.[a-z]{2,}$/i;

// Checked against the HOSTNAME only (the old regex ran on the whole URL and also matched
// things like box.com / wix.com because "x.com" was unanchored).
const BAD_HOSTS =
  /(^|\.)(producthunt\.com|twitter\.com|x\.com|linkedin\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|github\.com|apps\.apple\.com|play\.google\.com|medium\.com|wikipedia\.org|reddit\.com|crunchbase\.com|g2\.com|alternativeto\.net|techcrunch\.com|news\.ycombinator\.com)$/i;

function isBadHost(u: string): boolean {
  try {
    return BAD_HOSTS.test(new URL(u).hostname);
  } catch {
    return true;
  }
}

// One log line per failure so Vercel logs say exactly why a launch ended up as no_site.
const notes: string[] = [];
export function takeSiteNotes(): string[] {
  // called once at the end of every run, so the per-run Groq cap, timer and rate-limit flag start fresh
  groqCalls = 0;
  groqRunStart = 0;
  groqDisabled = false;
  return notes.splice(0, notes.length);
}
function why(name: string, step: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event: "site", name, step, ...extra }));
  notes.push(`${name}: ${step} ${Object.keys(extra).length ? JSON.stringify(extra).slice(0, 220) : ""}`.trim());
}

function nameKey(name: string): string {
  return name.toLowerCase().replace(/\.[a-z]{2,}$/, "").split(/\s+/)[0].replace(/[^a-z0-9]/g, "");
}

// "mismatch" only when we are fairly sure the URL is WRONG (domain doesn't exist, 404, or the page
// loads fine but never mentions the product). Blocked / timeout / 403 means "can't tell", so we accept:
// many real startup sites refuse Vercel's IPs, and the old strict check rejected them as no_site.
async function verify(url: string, name: string, strict = true): Promise<"ok" | "blocked" | "mismatch"> {
  const key = nameKey(name);
  try {
    if (key.length >= 3 && new URL(url).hostname.toLowerCase().includes(key)) return "ok";
    const r = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": UA, Accept: "text/html" },
    });
    if (r.status === 404 || r.status === 410) return "mismatch";
    if (!r.ok) return "blocked";
    const html = (await r.text()).slice(0, 300_000).toLowerCase();
    // strict=false (URLs that came from a web search): never reject just because the page text lacks the name
    return key.length < 3 || html.includes(key) || !strict ? "ok" : "mismatch";
  } catch (e) {
    const code = (e as any)?.cause?.code;
    return code === "ENOTFOUND" ? "mismatch" : "blocked";
  }
}

async function looksRight(url: string, name: string, strict = true): Promise<boolean> {
  const v = await verify(url, name, strict);
  if (v === "mismatch") why(name, "rejected_by_verify", { url });
  return v !== "mismatch";
}

// Follow Product Hunt's producthunt.com/r/... redirect by hand to reach the startup's real site.
async function resolvePhRedirect(url: string, name: string): Promise<string | null> {
  let current = url;
  for (let i = 0; i < 6; i++) {
    let host: string;
    try {
      host = new URL(current).hostname;
    } catch {
      return null;
    }
    if (!/(^|\.)producthunt\.com$/i.test(host)) {
      return isBadHost(current) ? null : new URL(current).origin;
    }
    try {
      const r = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": UA, Accept: "text/html" },
      });
      const loc = r.headers.get("location");
      if (!loc) {
        // Typical cause: Product Hunt / Cloudflare blocks the request (403/503) from Vercel's IPs.
        why(name, "ph_redirect_no_location", { status: r.status, server: r.headers.get("server") });
        return null;
      }
      current = new URL(loc, current).toString();
    } catch (e) {
      why(name, "ph_redirect_error", { error: (e as Error).message });
      return null;
    }
  }
  why(name, "ph_redirect_too_many_hops");
  return null;
}

// Normal sites: just the origin. GitHub Pages project sites live under a path
// (hensobo.github.io/earth-now/), so keep the first path segment or the origin is the wrong page.
function siteRoot(raw: string): string {
  const u = new URL(raw);
  if (/\.github\.io$/i.test(u.hostname)) {
    const seg = u.pathname.split("/").filter(Boolean)[0];
    if (seg) return `${u.origin}/${seg}`;
  }
  return u.origin;
}

// Optional fallback: real web search (set BRAVE_API_KEY). Much better than asking an LLM to guess.
async function searchSite(l: Launch): Promise<string | null> {
  const key = process.env.BRAVE_API_KEY;
  if (!key) return null;
  try {
    const q = encodeURIComponent(`${l.name} ${l.tagline}`);
    const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${q}&count=8`, {
      headers: { "X-Subscription-Token": key, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      why(l.name, "search_http_error", { status: r.status });
      return null;
    }
    const data: any = await r.json();
    for (const res of data.web?.results ?? []) {
      if (!res?.url || isBadHost(res.url)) continue;
      const origin = siteRoot(res.url);
      if (await looksRight(origin, l.name, false)) return origin;
    }
  } catch (e) {
    why(l.name, "search_error", { error: (e as Error).message });
  }
  return null;
}

// Free guess before any LLM call: most launches live at name.com / .io / .ai / ...
// All TLDs are checked in parallel. A candidate only counts if the page actually mentions the product
// name AND at least one word from its tagline, so parked or unrelated domains don't pass.
const GUESS_TLDS = ["com", "io", "ai", "app", "co", "dev", "so", "xyz"];
const PREFIX_TLDS = ["com", "io", "app"];
const PREFIXES = ["get", "try", "use"];

// Words that are rarely part of the domain: "Munito AI" -> munito.ai, "Yalqen Browser" -> yalqen.com
const GENERIC_WORDS = new Set([
  "ai", "app", "apps", "browser", "desktop", "mobile", "labs", "lab", "hq", "pro", "cli", "studio",
  "agent", "agents", "sdk", "api", "os", "ios", "for", "by", "the", "inc", "io",
]);

// Domain-looking variants of a launch name, best first (max 3).
function nameBases(name: string): string[] {
  const head = name
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .split(/\s+(?:for|by|from|with|on|-|–|—)\s+|[:|]/)[0];
  const words = head
    .replace(/\.[a-z]{2,}$/, "")
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ""))
    .filter((w) => w && !/^v?\d+$/.test(w)); // drop version tokens like "3" or "v2"
  const core = words.filter((w) => !GENERIC_WORDS.has(w));
  const out = new Set<string>();
  if (core.length) out.add(core.join(""));
  if (core[0]) out.add(core[0]);
  if (words.length) out.add(words.join(""));
  return [...out].filter((b) => b.length >= 3).slice(0, 3);
}

const PARKED = /(domain (is )?for sale|buy this domain|this domain (is|may be) for sale|parked (free|domain)|hugedomains|afternic|sedo\.com|dan\.com\/buy|godaddy\.com\/forsale)/i;

// Returns the URL if the page looks like the right product: it mentions the name AND at least one word from the
// tagline/description, and it isn't a parked domain.
async function probeGuess(url: string, nameLower: string, pool: string[]): Promise<string | null> {
  try {
    const r = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
      headers: { "User-Agent": UA, Accept: "text/html" },
    });
    if (!r.ok) return null;
    const html = (await r.text()).slice(0, 300_000).toLowerCase();
    if (PARKED.test(html.slice(0, 20_000))) return null;
    const key = nameKey(nameLower);
    const mentionsName = html.includes(nameLower) || (key.length >= 3 && html.includes(key));
    const mentionsTopic = !pool.length || pool.some((w) => html.includes(w));
    return mentionsName && mentionsTopic ? url : null;
  } catch {
    return null;
  }
}

async function guessDomains(l: Launch): Promise<string | null> {
  const bases = nameBases(l.name);
  if (!bases.length) return null;
  const nameLower = l.name.toLowerCase();
  const pool = [
    ...l.tagline.toLowerCase().split(/\W+/).filter((w) => w.length >= 5),
    ...(l.description ?? "").toLowerCase().split(/\W+/).filter((w) => w.length >= 7).slice(0, 40),
  ];

  // Stage 1: each name variant on every TLD (8 requests at a time, in parallel)
  for (const base of bases) {
    const hits = await Promise.all(GUESS_TLDS.map((t) => probeGuess(`https://${base}.${t}`, nameLower, pool)));
    const hit = hits.find(Boolean) ?? null; // TLD order above decides ties (.com first)
    if (hit) {
      why(l.name, "domain_guess_hit", { url: hit });
      return hit;
    }
  }

  // Stage 2: get/try/use prefixes on the best variant (geticonjar.com, usefoo.app, ...)
  const base = bases[0];
  const combos = PREFIXES.flatMap((p) => PREFIX_TLDS.map((t) => `https://${p}${base}.${t}`));
  const hits = await Promise.all(combos.map((u) => probeGuess(u, nameLower, pool)));
  const hit = hits.find(Boolean) ?? null;
  if (hit) why(l.name, "domain_guess_hit", { url: hit, stage: "prefix" });
  return hit;
}

// The PH API's productLinks entry of type WEBSITE is the startup's real URL (no redirect to follow).
function directLink(l: Launch): string | null {
  for (const p of l.productLinks ?? []) {
    if (!p?.url) continue;
    if (p.type && !/website/i.test(p.type)) continue;
    if (isBadHost(p.url)) continue;
    try {
      return siteRoot(p.url);
    } catch {
      /* ignore bad url */
    }
  }
  return null;
}

// Groq (OpenAI-compatible API). Chat models tried in order; a 404 moves to the next one.
// Set GROQ_MODEL in the environment to override the first choice without a code change.
// gpt-oss models can search the web through Groq's built-in browser_search tool (enabled in the request
// below). Without that tool they guess from memory, and sometimes try to call it anyway, which Groq
// rejects with "Tool choice is none, but model called a tool". (groq/compound* gave 404 on this account.)
const MODEL_CANDIDATES = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];

const GROQ_CALL_MS = Number(process.env.GROQ_CALL_MS ?? 45_000);

async function groq(prompt: string): Promise<{ text: string; model: string }> {
  const candidates = [...new Set([process.env.GROQ_MODEL, ...MODEL_CANDIDATES].filter(Boolean) as string[])];
  let lastError = "no model tried";
  const deadline = Date.now() + GROQ_CALL_MS; // hard cap for this whole call, model fallbacks included

  for (const model of candidates) {
    if (deadline - Date.now() < 5000) throw new Error(`Groq call deadline reached. Last: ${lastError.slice(0, 160)}`);
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${env("GROQ_API_KEY").trim()}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        ...(model.startsWith("openai/gpt-oss")
          ? { tools: [{ type: "browser_search" }], tool_choice: "required" }
          : {}),
      }),
      signal: AbortSignal.timeout(Math.min(40_000, deadline - Date.now())),
    });
    if (res.status === 429) {
      // Rate limited: do NOT retry. Each browser_search call can use ~37k tokens, so retrying only burns
      // more of the quota. Switch Groq off for the rest of this run; the next daily run starts fresh.
      lastError = `Groq 429 for model ${model}: ${(await res.text()).slice(0, 160)}`;
      groqDisabled = true;
      why("groq", "rate_limited_disabled_for_run", { model, detail: lastError.slice(0, 160) });
      throw new Error(lastError);
    }
    if (res.status === 400 || res.status === 403 || res.status === 404) {
      // model unknown / not enabled for this org / rejected: try the next candidate, but say so
      lastError = `Groq ${res.status} for model ${model}: ${(await res.text()).slice(0, 200)}`;
      why("groq", "model_skipped", { model, status: res.status, detail: lastError.slice(0, 160) });
      continue;
    }
    if (!res.ok) throw new Error(`Groq ${res.status} (${model}): ${(await res.text()).slice(0, 200)}`);
    const data: any = await res.json();
    return { text: data.choices?.[0]?.message?.content ?? "", model };
  }
  throw new Error(`${lastError}. Tried: ${candidates.join(", ")}`);
}

// All Groq calls go through ONE queue with a gap between them, no matter how many launches are
// processed in parallel. This is what stops the "sent too fast" 429s.
const GROQ_GAP_MS = Number(process.env.GROQ_GAP_MS ?? 4000);
const GROQ_MAX_CALLS = Number(process.env.GROQ_MAX_CALLS ?? 4);
// Search lookups run one at a time (~10-20s each). Stop starting new ones after this many ms so the run
// still has time to find emails and send inside Vercel's 300s limit.
const GROQ_BUDGET_MS = Number(process.env.GROQ_BUDGET_MS ?? 110_000);
let groqRunStart = 0;
let groqChain: Promise<unknown> = Promise.resolve();
let lastGroqAt = 0;
let groqCalls = 0;
let groqDisabled = false; // set on a 429, cleared by takeSiteNotes() at the end of the run

function groqQueued(prompt: string): Promise<{ text: string; model: string }> {
  const run = groqChain.then(async () => {
    if (groqDisabled) throw new Error("Groq disabled for this run (rate limited)");
    const wait = lastGroqAt + GROQ_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await groq(prompt);
    } finally {
      lastGroqAt = Date.now();
    }
  });
  groqChain = run.catch(() => undefined);
  return run;
}

async function guessWithGroq(l: Launch): Promise<string | null> {
  if (!groqRunStart) groqRunStart = Date.now();
  if (groqDisabled || groqCalls >= GROQ_MAX_CALLS || Date.now() - groqRunStart > GROQ_BUDGET_MS) {
    why(l.name, "groq_cap_reached", { calls: groqCalls, disabled: groqDisabled, elapsedMs: Date.now() - groqRunStart });
    return null;
  }
  groqCalls++;
  why(l.name, "groq_attempt", { keySet: !!process.env.GROQ_API_KEY });
  const prompt = `Search the web and find the official website (homepage) of this startup, which launched on Product Hunt recently.

Name: ${l.name}
Tagline: ${l.tagline}
Description: ${l.description ?? "(none)"}

The answer must be the product's own homepage, not Product Hunt, social media, app stores, GitHub, or news articles.
If you cannot find it, answer null. Do not invent a URL.

Respond with ONLY this JSON and nothing else: {"url": "https://..." }  or  {"url": null}`;

  let text: string;
  let model = "";
  try {
    const g = await groqQueued(prompt);
    text = g.text;
    model = g.model;
  } catch (e) {
    why(l.name, "groq_failed", { error: (e as Error).message });
    return null;
  }
  why(l.name, "groq_answer", { model, text: text.replace(/\s+/g, " ").slice(0, 200) });
  const m = text.match(/\{[\s\S]*?\}/);
  if (!m) {
    why(l.name, "groq_no_json");
    return null;
  }

  let url: string | null = null;
  try {
    url = JSON.parse(m[0]).url;
  } catch {
    why(l.name, "groq_bad_json");
    return null;
  }
  if (!url || !/^https?:\/\//i.test(url) || isBadHost(url)) {
    why(l.name, "groq_unusable_url", { url });
    return null;
  }

  const origin = siteRoot(url);
  return (await looksRight(origin, l.name, false)) ? origin : null;
}

export async function findSite(l: Launch): Promise<string | null> {
  const name = l.name.trim();

  // 1) Launch name is already a domain
  if (DOMAIN_NAME.test(name)) {
    const guess = `https://${name}`;
    if (await looksRight(guess, name)) return guess;
  }

  // 1b) Direct website link from the PH API (no redirect, so Cloudflare can't block it)
  const direct = directLink(l);
  if (direct) {
    console.log(JSON.stringify({ event: "site", name, step: "direct_product_link", url: direct }));
    return direct;
  }

  // 2) Product Hunt's redirect. Use it right away if the page checks out; otherwise keep it
  //    as a fallback and let search / guessing try first (same order as the original code).
  const resolved = await resolvePhRedirect(l.website, name);
  if (resolved && (await looksRight(resolved, name))) return resolved;

  // 3) Real web search (only if BRAVE_API_KEY is set)
  const searched = await searchSite(l);
  if (searched) return searched;

  // 4) Free domain guess (name.com, name.io, ...), verified against the page text. No LLM, no quota.
  const domainGuess = await guessDomains(l);
  if (domainGuess) return domainGuess;

  // 5) Last resort: LLM web search (capped, and switched off for the run after a 429)
  const guessed = await guessWithGroq(l);
  if (guessed) return guessed;

  // 6) Nothing verified anything better: use the unverified redirect target rather than lose the launch
  if (resolved) {
    why(name, "using_unverified_redirect", { resolved });
    return resolved;
  }

  why(name, "no_site", { website: l.website.slice(0, 80) });
  return null;
}
