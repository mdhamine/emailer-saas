import { env } from "./util";

export type Launch = {
  id: string;
  name: string;
  tagline: string;
  description: string | null;
  website: string;
  url: string;
  votesCount: number;
  productLinks?: { type: string; url: string }[];
};

const QUERY = `
query($after: DateTime!, $before: DateTime!, $first: Int!, $cursor: String) {
  posts(postedAfter: $after, postedBefore: $before, order: VOTES, first: $first, after: $cursor) {
    pageInfo { endCursor hasNextPage }
    edges { node { id name tagline description website url votesCount productLinks { type url } } }
  }
}`;

// Product Hunt returns at most ~20 posts per request, so more launches need paging with a cursor.
const PAGE_SIZE = 20;
const MAX_PAGES = 15;

// Stateless de-duplication: each run covers exactly ONE full UTC day
// (yesterday 00:00Z -> today 00:00Z), so consecutive daily runs never overlap
// or leave gaps, even if Vercel fires the cron a few minutes late.
export function dayWindow(dateStr?: string): { after: string; before: string } {
  const start = dateStr
    ? new Date(`${dateStr}T00:00:00Z`)
    : new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const after = dateStr ? start : new Date(start.getTime() - 86_400_000);
  const before = dateStr ? new Date(start.getTime() + 86_400_000) : start;
  return { after: after.toISOString(), before: before.toISOString() };
}

async function fetchPage(
  window: { after: string; before: string },
  first: number,
  cursor: string | null,
): Promise<{ launches: Launch[]; endCursor: string | null; hasNextPage: boolean }> {
  const res = await fetch("https://api.producthunt.com/v2/api/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env("PH_TOKEN").trim()}`,
    },
    body: JSON.stringify({ query: QUERY, variables: { ...window, first, cursor } }),
  });

  const raw = await res.text();
  if (!res.ok) {
    console.log(JSON.stringify({ event: "ph_fetch", status: res.status, body: raw.slice(0, 300) }));
    throw new Error(`Product Hunt API ${res.status}: ${raw.slice(0, 300)}`);
  }

  const json: any = JSON.parse(raw);
  if (json.errors) {
    console.log(JSON.stringify({ event: "ph_fetch", errors: json.errors }));
    throw new Error(`Product Hunt API: ${JSON.stringify(json.errors)}`);
  }

  const posts = json.data.posts;
  const launches: Launch[] = posts.edges.map((e: any) => {
    const l = e.node as Launch;
    // Prefer a direct WEBSITE link (not a producthunt.com redirect) if the API provides one
    const direct = (l.productLinks ?? []).find((p) => p.type === "WEBSITE" && !/producthunt\.com/i.test(p.url));
    return direct ? { ...l, website: direct.url } : l;
  });
  return {
    launches,
    endCursor: posts.pageInfo?.endCursor ?? null,
    hasNextPage: !!posts.pageInfo?.hasNextPage,
  };
}

// `total` = how many launches you want in all (highest-voted first). Fetched page by page.
export async function fetchLaunches(window: { after: string; before: string }, total = 40): Promise<Launch[]> {
  const all: Launch[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES && all.length < total; page++) {
    const { launches, endCursor, hasNextPage } = await fetchPage(window, Math.min(PAGE_SIZE, total - all.length), cursor);
    for (const l of launches) {
      if (!seen.has(l.id)) {
        seen.add(l.id);
        all.push(l);
      }
    }
    if (!hasNextPage || !endCursor || launches.length === 0) break;
    cursor = endCursor;
  }

  console.log(
    JSON.stringify({
      event: "ph_fetch",
      window,
      wanted: total,
      count: all.length,
      sample: all.slice(0, 3).map((l) => ({ name: l.name, website: l.website })),
    }),
  );
  return all;
}
