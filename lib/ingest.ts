import { parseTweetId, startReplies, replyRunStatus, readReplies, repliesToLaunches } from "./twitter";
import { launchesCol, type LaunchDoc } from "./db";

const clampN = (n: number) => Math.min(Math.max(Number(n) || 200, 1), 1000);

/** Step 1: start the Apify run. Returns right away. */
export async function startIngest(tweetInput: string, n = 200) {
  const tweetId = parseTweetId(tweetInput);
  const max = clampN(n);
  const runId = await startReplies(tweetId, max);
  return { tweetId, runId, n: max };
}

/** Step 2 (polled): if the run is done, queue its replies as pending for today's list. Safe to call repeatedly. */
export async function checkIngest(runId: string, tweetId: string, n = 200) {
  const { status, datasetId } = await replyRunStatus(runId);
  if (status === "READY" || status === "RUNNING") return { done: false, status };
  if (status !== "SUCCEEDED") throw new Error(`Apify run ${status} (${runId})`);

  const replies = await readReplies(datasetId, tweetId, clampN(n));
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
  return { done: true, status, tweetId, replies: replies.length, withSite: launches.length, inserted };
}
