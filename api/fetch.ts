import { fetchLaunches, dayWindow } from "../lib/producthunt";
import { launchesCol, type LaunchDoc } from "../lib/db";

// Runs once a day. Fetches the PH list and stores it. Safe to re-run: existing launches are never touched,
// so a manual re-run can't reset status or cause duplicate sends.
//   GET /api/fetch                   (Authorization: Bearer CRON_SECRET)
//   GET /api/fetch?date=2026-11-24   backfill a specific UTC day
export async function GET(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  try {
    const date = new URL(req.url).searchParams.get("date") ?? undefined;
    const window = dayWindow(date);
    const day = window.start.slice(0, 10);
    const listDate = new Date().toISOString().slice(0, 10); // today's list
    const list = await fetchLaunches(window, Number(process.env.LAUNCH_COUNT ?? 1000));

    let inserted = 0;
    if (list.length) {
      const col = await launchesCol();
      const res = await col.bulkWrite(
        list.map((l) => ({
          updateOne: {
            filter: { _id: l.id },
            update: {
              $setOnInsert: { ...l, _id: l.id, day, listDate, status: "pending", fetchedAt: new Date() } as LaunchDoc,
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      inserted = res.upsertedCount;
    }
    return Response.json({ listDate, day, fetched: list.length, inserted });
  } catch (e) {
    console.error("fetch failed:", (e as Error).message);
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
