import { ApifyClient } from "apify-client";
import { getDomain } from "tldts";
import type { Launch } from "./producthunt";

// https://apify.com/clearpath/reddit-post-comments-bulk-scraper
const ACTOR = process.env.APIFY_REDDIT_ACTOR ?? "clearpath/reddit-post-comments-bulk-scraper";
const client = () => new ApifyClient({ token: process.env.APIFY_TOKEN });

// Never the startup's own site: Reddit itself, social, app stores, image hosts, news.
const BAD_HOSTS =
  /(^|\.)(reddit\.com|redd\.it|redditmedia\.com|redditstatic\.com|imgur\.com|giphy\.com|t\.co|twitter\.com|x\.com|producthunt\.com|linkedin\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|discord\.gg|discord\.com|github\.com|apps\.apple\.com|play\.google\.com|chromewebstore\.google\.com|docs\.google\.com|forms\.gle|medium\.com|substack\.com|wikipedia\.org|crunchbase\.com|g2\.com|alternativeto\.net|techcrunch\.com|news\.ycombinator\.com)$/i;

// Full URLs, plus bare domains ("check out mytool.io"), which are common on Reddit.
// The lookbehind skips the domain part of email addresses and the middle of longer strings.
const LINK_RE =
  /https?:\/\/[^\s"'()<>\[\]]+|(?<![@\w.\/-])(?:[a-z0-9-]+\.)+(?:com|io|ai|app|co|dev|so|xyz|org|me|sh)(?![\w-]|\.\w)(?:\/[^\s"'()<>\[\]]*)?/gi;

export function isRedditUrl(input: string): boolean {
  try {
    const u = new URL(input);
    if (/^(.+\.)?redd\.it$/i.test(u.hostname)) return u.pathname.length > 1;
    return /^(.+\.)?reddit\.com$/i.test(u.hostname) && /\/(comments|s|gallery)\/\w+/.test(u.pathname);
  } catch {
    return false;
  }
}

/** Starts the Apify run and returns immediately with its id. */
export async function startComments(postUrl: string, max: number): Promise<string> {
  const run = await client()
    .actor(ACTOR)
    .start({ postUrl, maxCommentsPerPost: max, expandAllComments: true });
  return run.id;
}

export async function readComments(datasetId: string, max: number): Promise<any[]> {
  // +10: the dataset also holds the post row
  const { items } = await client().dataset(datasetId).listItems({ limit: max + 10 });
  const post = items.find((i: any) => i._type === "post") as any;
  if (post && post._status !== "found") throw new Error(`Reddit post is ${post._status}`);
  return items.filter((i: any) => i._type === "comment").slice(0, max);
}

/** Turn comments into Launch-shaped records so api/cron.ts works on them unchanged. */
export function commentsToLaunches(comments: any[]): Launch[] {
  const seenDomains = new Set<string>();
  const out: Launch[] = [];
  for (const c of comments) {
    // skip the post's author, moderators, bots and deleted comments
    if (c.isDeleted || c.isSubmitter || c.distinguishedAs || c.author === "AutoModerator") continue;
    const body = String(c.body ?? "").replace(/\\([_.\-])/g, "$1"); // undo markdown escapes
    for (const match of body.match(LINK_RE) ?? []) {
      const raw = match.replace(/[.,!?:;*_]+$/, "");
      let origin: string, host: string;
      try {
        const x = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
        origin = x.origin;
        host = x.hostname;
      } catch {
        continue;
      }
      if (BAD_HOSTS.test(host)) continue;
      // allowPrivateDomains: foo.vercel.app and bar.vercel.app are different startups
      const root = getDomain(host, { allowPrivateDomains: true });
      if (!root || seenDomains.has(root)) continue;
      seenDomains.add(root);
      const brand = root.split(".")[0];
      out.push({
        id: `rd:${c.id}`,
        name: brand.charAt(0).toUpperCase() + brand.slice(1),
        tagline: body.slice(0, 200),
        website: origin,
        url: c.url ?? `https://www.reddit.com${c.permalink ?? ""}`,
        productLinks: [{ type: "WEBSITE", url: origin }], // findSite() takes this directly
      });
      break; // one site per comment
    }
  }
  return out;
}
