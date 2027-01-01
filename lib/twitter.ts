import { ApifyClient } from "apify-client";
import { getDomain } from "tldts";
import type { Launch } from "./producthunt";
import { mapPool } from "./pool";

// https://apify.com/clappi/x-twitter-comments-scraper
const ACTOR = process.env.APIFY_ACTOR ?? "clappi/x-twitter-comments-scraper";
const client = () => new ApifyClient({ token: process.env.APIFY_TOKEN });

// Never the startup's own site: social, app stores, news, Twitter's own link/media hosts.
const BAD_HOSTS =
  /(^|\.)(t\.co|twimg\.com|pic\.x\.com|pic\.twitter\.com|producthunt\.com|twitter\.com|x\.com|linkedin\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|github\.com|apps\.apple\.com|play\.google\.com|medium\.com|wikipedia\.org|reddit\.com|crunchbase\.com|g2\.com|alternativeto\.net|techcrunch\.com|news\.ycombinator\.com)$/i;

// Full URLs, plus bare domains ("check out mytool.io").
const LINK_RE =
  /https?:\/\/[^\s"'()<>\[\]]+|(?<![@\w.\/-])(?:[a-z0-9-]+\.)+(?:com|io|ai|app|co|dev|so|xyz|org|me|sh)(?![\w-]|\.\w)(?:\/[^\s"'()<>\[\]]*)?/gi;

export function parseTweetId(input: string): string {
  const m = input.match(/status\/(\d+)/) ?? input.match(/^(\d{5,})$/);
  if (!m) throw new Error(`Cannot find a tweet id in "${input}"`);
  return m[1];
}

type Reply = { id: string; text: string; urls: string[] };

// Links in tweet text are often t.co short links: read where they point.
async function expand(url: string): Promise<string> {
  if (!/^https?:\/\/t\.co\//i.test(url)) return url;
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    return r.headers.get("location") ?? url;
  } catch {
    return url;
  }
}

async function toReply(item: any): Promise<Reply | null> {
  const id = String(item.comment_id ?? "");
  const text = String(item.text ?? "");
  if (!/^\d+$/.test(id)) return null;

  const links = (text.match(LINK_RE) ?? []).map((m) => {
    const raw = m.replace(/[.,!?:;…]+$/, "");
    return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  });
  const urls = (await Promise.all(links.map(expand))).filter((u) => {
    try {
      return !BAD_HOSTS.test(new URL(u).hostname);
    } catch {
      return false;
    }
  });
  return { id, text, urls };
}

/** Starts the Apify run and returns immediately with its id. */
export async function startReplies(tweetId: string, max: number): Promise<string> {
  const run = await client()
    .actor(ACTOR)
    .start(
      { postUrls: [`https://x.com/i/status/${tweetId}`], maxCommentsPerPost: max },
      { timeout: 900 }, // the actor's default is 300s; the web page polls for up to 15 min
    );
  return run.id;
}

export async function replyRunStatus(runId: string): Promise<{ status: string; datasetId: string }> {
  const run = await client().run(runId).get();
  if (!run) throw new Error(`Apify run ${runId} not found`);
  return { status: run.status, datasetId: run.defaultDatasetId };
}

export async function readReplies(datasetId: string, tweetId: string, max: number): Promise<Reply[]> {
  const { items } = await client().dataset(datasetId).listItems({ limit: max });
  const seen = new Map<string, Reply>();
  for (const res of await mapPool(items, 10, toReply)) {
    if (!res.ok) continue;
    const r = res.value;
    if (r && r.id !== tweetId && !seen.has(r.id)) seen.set(r.id, r);
  }
  console.log(`apify: ${items.length} items -> ${seen.size} replies for ${tweetId}`);
  return [...seen.values()];
}

/** Turn replies into Launch-shaped records so api/cron.ts works on them unchanged. */
export function repliesToLaunches(replies: Reply[], tweetId: string): Launch[] {
  const seenDomains = new Set<string>();
  const out: Launch[] = [];
  for (const r of replies) {
    for (const u of r.urls) {
      let origin: string, host: string;
      try {
        const x = new URL(u);
        origin = x.origin;
        host = x.hostname;
      } catch {
        continue;
      }
      // allowPrivateDomains: foo.vercel.app and bar.vercel.app are different startups
      const root = getDomain(host, { allowPrivateDomains: true }) ?? host;
      if (seenDomains.has(root)) continue;
      seenDomains.add(root);
      const brand = root.split(".")[0];
      out.push({
        id: `tw:${r.id}`,
        name: brand.charAt(0).toUpperCase() + brand.slice(1), // used in "technical founder of {name}"
        tagline: r.text.slice(0, 200),
        website: origin,
        url: `https://x.com/i/status/${r.id}`,
        slug: tweetId,
        productLinks: [{ type: "WEBSITE", url: origin }], // findSite() takes this directly, no redirect
      });
      break; // one site per reply
    }
  }
  return out;
}
