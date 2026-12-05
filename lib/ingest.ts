import { fetchReplies, parseTweetId, repliesToLaunches } from "./twitter";
import { launchesCol, type LaunchDoc } from "./db";

/** Fetch a post's replies, find their sites and queue them as pending for today's list. Safe to re-run. */
export async function ingestTweet(tweetInput: string, n = 200) {
  const tweetId = parseTweetId(tweetInput);
  const max = Math.min(Math.max(n, 1), 1000);

  const replies = await fetchReplies(tweetId, max);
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
  return { tweetId, replies: replies.length, withSite: launches.length, inserted };
}
