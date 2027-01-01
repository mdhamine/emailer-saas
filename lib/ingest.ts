import { parseTweetId, startReplies, replyRunStatus, readReplies, repliesToLaunches } from "./twitter";
import { isRedditUrl, startComments, readComments, commentsToLaunches } from "./reddit";
import type { Launch } from "./producthunt";
import { launchesCol, type LaunchDoc } from "./db";

export type Source = "twitter" | "reddit";

const clampN = (n: number) => Math.min(Math.max(Number(n) || 200, 1), 1000);

/** Step 1: start the Apify run. Returns right away. */
export async function startIngest(input: string, n = 200) {
  const max = clampN(n);
  if (isRedditUrl(input)) {
    const runId = await startComments(input, max);
    return { source: "reddit" as Source, runId, tweetId: "", n: max };
  }
  const tweetId = parseTweetId(input);
  const runId = await startReplies(tweetId, max);
  return { source: "twitter" as Source, runId, tweetId, n: max };
}

/** Step 2 (polled): if the run is done, queue the sites as pending for today's list. Safe to call repeatedly. */
export async function checkIngest(source: Source, runId: string, tweetId: string, n = 200) {
  // replyRunStatus works for any Apify run, Reddit included
  const { status, datasetId } = await replyRunStatus(runId);
  if (status === "READY" || status === "RUNNING") return { done: false, status };
  if (status !== "SUCCEEDED") throw new Error(`Apify run ${status} (${runId})`);

  let replies: number;
  let launches: Launch[];
  if (source === "reddit") {
    const comments = await readComments(datasetId, clampN(n));
    replies = comments.length;
    launches = commentsToLaunches(comments);
  } else {
    const found = await readReplies(datasetId, tweetId, clampN(n));
    replies = found.length;
    launches = repliesToLaunches(found, tweetId);
  }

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
              source,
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
  return { done: true, status, source, replies, withSite: launches.length, inserted };
}
