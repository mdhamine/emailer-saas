import { launchesCol } from "../lib/db";

// DELETE /api/clear   (Authorization: Bearer CRON_SECRET)
// Empties the `launches` collection only. `sent` is kept, so nobody gets emailed twice.
export async function DELETE(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response(JSON.stringify({ error: "Wrong secret" }), { status: 401 });
  }
  try {
    const res = await (await launchesCol()).deleteMany({});
    return Response.json({ deleted: res.deletedCount });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
