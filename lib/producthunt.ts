export interface Launch {
  id: string;
  name: string;
  tagline: string;
  website: string;
  url: string;
  description?: string;
  slug?: string;
  votesCount?: number;
  createdAt?: string;
  makers?: { name?: string; username?: string; twitterUsername?: string; websiteUrl?: string }[];
  // Direct product links from the PH API. Product Hunt's /r/ redirect in `website` is blocked (403) from Vercel's IPs,
  // so these are the best way to get the real site. May be absent if the API rejects the field.
  productLinks?: { type?: string; url?: string }[];
}

const ENDPOINT = "https://api.producthunt.com/v2/api/graphql";
const PAGE_SIZE = 20; // Product Hunt returns at most 20 per page
const MAX_PAGES = 50; // safety stop (1000 launches); raise if you ever need more

// productLinks gives the startup's real URL. If PH's schema rejects the field, we drop it and carry on without it.
let withLinks = true;
const buildQuery = () => `
  query ($after: String, $start: DateTime, $end: DateTime) {
    posts(first: ${PAGE_SIZE}, after: $after, postedAfter: $start, postedBefore: $end, order: VOTES) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id name tagline description slug website url votesCount createdAt
        ${withLinks ? "productLinks { type url }" : ""}
        makers { name username twitterUsername websiteUrl }
      }
    }
  }
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(after: string | null, start: string, end: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${process.env.PH_TOKEN}`,
      },
      body: JSON.stringify({ query: buildQuery(), variables: { after, start, end } }),
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after")) || 5 * (attempt + 1);
      console.warn(`PH rate limited, waiting ${retryAfter}s`);
      await sleep(retryAfter * 1000);
      continue;
    }
    if (!res.ok) {
      const t = await res.text();
      if (withLinks && t.includes("productLinks")) {
        console.warn("PH API rejected productLinks, retrying without it");
        withLinks = false;
        continue;
      }
      throw new Error(`Product Hunt API ${res.status}: ${t}`);
    }

    const json: any = await res.json();
    if (json.errors?.length) {
      if (withLinks && JSON.stringify(json.errors).includes("productLinks")) {
        console.warn("PH API rejected productLinks, retrying without it");
        withLinks = false;
        continue;
      }
      throw new Error(`Product Hunt GraphQL: ${JSON.stringify(json.errors)}`);
    }
    return json.data.posts as {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Launch[];
    };
  }
  throw new Error("Product Hunt API: rate limited too many times");
}

/**
 * Fetches launches between start and end (ISO strings) by following the cursor.
 * Stops paging as soon as `max` launches have been collected (default: no cap).
 */
export async function fetchAllLaunches(start: string, end: string, max = Infinity): Promise<Launch[]> {
  const all: Launch[] = [];
  const seen = new Set<string>();
  let after: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const posts = await fetchPage(after, start, end);
    for (const n of posts.nodes) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        all.push(n);
      }
    }
    if (all.length >= max) break; // enough launches, don't fetch more pages
    if (!posts.pageInfo.hasNextPage || !posts.pageInfo.endCursor) break;
    after = posts.pageInfo.endCursor;
    await sleep(300); // be gentle with the complexity limit
  }

  console.log(`Fetched ${all.length} launches for ${start} -> ${end}`);
  return all;
}

/** Yesterday 00:00Z to today 00:00Z, matching the README's stateless window. */
export function yesterdayWindowUTC(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  const s = start.toISOString();
  const e = end.toISOString();
  // extra aliases in case the existing cron.ts uses different field names
  return { start: s, end: e, after: s, before: e, postedAfter: s, postedBefore: e };
}

/**
 * Name used by the existing api/cron.ts and api/launches.ts.
 * No argument -> yesterday's window. "YYYY-MM-DD" -> that exact UTC day (00:00Z to the next 00:00Z).
 */
export function dayWindow(date?: string) {
  if (!date) return yesterdayWindowUTC();
  const start = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) throw new Error(`Bad date "${date}", expected YYYY-MM-DD`);
  const s = start.toISOString();
  const e = new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
  return { start: s, end: e, after: s, before: e, postedAfter: s, postedBefore: e };
}

const toIso = (v: unknown): string | undefined =>
  v instanceof Date ? v.toISOString() : typeof v === "string" ? v : undefined;

/**
 * Name used by the existing api/cron.ts. Accepts any of:
 *   fetchLaunches()                       -> yesterday's window
 *   fetchLaunches(window)                 -> window = { start, end } (or after/before, Dates or strings)
 *   fetchLaunches(startISO, endISO)
 *   fetchLaunches(window, limit)
 *   fetchLaunches(startISO, endISO, limit)
 * Returns ALL launches unless a numeric limit is passed.
 */
export async function fetchLaunches(a?: any, b?: any, c?: any): Promise<Launch[]> {
  let start: string | undefined;
  let end: string | undefined;
  let limit: number | undefined;

  if (a && typeof a === "object" && !(a instanceof Date)) {
    start = toIso(a.start ?? a.after ?? a.postedAfter ?? a.from);
    end = toIso(a.end ?? a.before ?? a.postedBefore ?? a.to);
    limit = typeof b === "number" ? b : typeof a.limit === "number" ? a.limit : undefined;
  } else if (a !== undefined) {
    start = toIso(a);
    end = toIso(b);
    limit = typeof c === "number" ? c : typeof b === "number" ? b : undefined;
  }

  if (!start || !end) {
    const w = yesterdayWindowUTC();
    start = w.start;
    end = w.end;
  }

  const cap = limit && limit > 0 ? limit : Infinity;
  const all = await fetchAllLaunches(start, end, cap);
  return cap === Infinity ? all : all.slice(0, cap);
}
