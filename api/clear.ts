import { launchesCol } from "../lib/db";

// DELETE /api/clear   (Authorization: Bearer CRON_SECRET)
// Empties the `launches` collection only. `sent` is kept, so nobody gets emailed twice.
export async function DELETE(req: Request): Promise<Response> {

  try {
    const res = await (await launchesCol()).deleteMany({});
    return Response.json({ deleted: res.deletedCount });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
