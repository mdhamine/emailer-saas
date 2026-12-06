import { ApifyClient } from "apify-client";
import { getDomain } from "tldts";
import type { Launch } from "./producthunt";

const ACTOR = process.env.APIFY_ACTOR ?? "xquik/x-reply-scraper";
const client = () => new ApifyClient({ token: process.env.APIFY_TOKEN });

// Never the startup's own site: social, app stores, news, Twitter's own link/media hosts.
const BAD_HOSTS =
  /(^|\.)(t\.co|twimg\.com|pic\.x\.com|pic\.twitter\.com|producthunt\.com|twitter\.com|x\.com|linkedin\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|github\.com|apps\.apple\.com|play\.google\.com|medium\.com|wikipedia\.org|reddit\.com|crunchbase\.com|g2\.com|alternativeto\.net|techcrunch\.com|news\.ycombinator\.com)$/i;

const usableUrl = (u: string) => {
  try {
    return !BAD_HOSTS.test(new URL(u).hostname);
  } catch {
    return false;
  }
};

export function parseTweetId(input: string): string {
  const m = input.match(/status\/(\d+)/) ?? input.match(/^(\d{5,})$/);
  if (!m) throw new Error(`Cannot find a tweet id in "${input}"`);
  return m[1];
}

type Reply = { id: string; text: string; urls: string[] };

// The actor's output schema isn't known here, so read each dataset item generically:
// id + text for the reply, and every usable http(s) string anywhere in the item as a candidate site
// (reply text, link entities, the author's profile website, ...).
function toReply(item: any): Reply | null {
  const id = String(item.id ?? item.id_str ?? item.tweetId ?? item.rest_id ?? "");
  const text = String(item.text ?? item.full_text ?? item.fullText ?? "");
  if (!/^\d+$/.test(id)) return null;

  const urls = new Set<string>();
  const grab = (n: any) => {
    if (typeof n === "string") {
      for (const m of n.matchAll(/https?:\/\/[^\s"')<>]+/gi)) if (usableUrl(m[0])) urls.add(m[0]);
    } else if (Array.isArray(n)) n.forEach(grab);
    else if (n && typeof n === "object") Object.values(n).forEach(grab);
  };
  grab(item);
  return { id, text, urls: [...urls] };
}

/** Starts the Apify run and returns immediately with its id. */
export async function startReplies(tweetId: string, max: number): Promise<string> {
  const run = await client()
    .actor(ACTOR)
    .start({ startUrls: [{ url: `https://x.com/i/status/${tweetId}` }], maxItems: max });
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
  for (const it of items) {
    const r = toReply(it);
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
      const root = getDomain(host) ?? host;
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
