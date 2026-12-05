import { fetchReplies, parseTweetId, repliesToLaunches } from "../lib/twitter";
import { launchesCol, type LaunchDoc } from "../lib/db";

// GET /api/fetch-tweet?tweet=https://x.com/user/status/123&n=200   (Authorization: Bearer CRON_SECRET)
// Stores reply sites as pending launches for TODAY's list; /api/cron sends them. Safe to re-run:
// existing docs are never touched, so status is not reset and nobody is emailed twice.
export async function GET(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  try {
    const q = new URL(req.url).searchParams;
    const tweetId = parseTweetId(q.get("tweet") ?? "");
    const n = Math.min(Number(q.get("n") ?? 200), 1000);

    const replies = await fetchReplies(tweetId, n);
    const launches = repliesToLaunches(replies, tweetId);

    const today = new Date().toISOString().slice(0, 10);
    let inserted = 0;
    if (launches.length) {
      const col = await launchesCol();
      const res = await col.bulkWrite(
        launches.map((l) => ({
          updateOne: {
            filter: { _id: l.id },
            update: {
              $setOnInsert: {
                ...l,
                _id: l.id,
                day: today,
                listDate: today,
                status: "pending",
                source: "twitter",
                fetchedAt: new Date(),
              } as LaunchDoc,
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      inserted = res.upsertedCount;
    }
    return Response.json({ tweetId, replies: replies.length, withSite: launches.length, inserted });
  } catch (e) {
    console.error("fetch-tweet failed:", (e as Error).message);
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
