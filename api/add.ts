import { startIngest, checkIngest } from "../lib/ingest";

// Used by public/index.html. Open endpoint: no auth.
//   POST /api/add                         { tweet, n }  -> starts the run, returns { runId, tweetId, n }
//   GET  /api/add?run=ID&tweet=ID&n=200                 -> { done:false, status } or { done:true, replies, withSite, inserted }
export async function POST(req: Request): Promise<Response> {
  try {
    const body: any = await req.json().catch(() => ({}));
    return Response.json(await startIngest(String(body.tweet ?? ""), Number(body.n ?? 200)));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: Request): Promise<Response> {
  try {
    const q = new URL(req.url).searchParams;
    const run = q.get("run");
    const tweet = q.get("tweet");
    if (!run || !tweet) return Response.json({ error: "run and tweet are required" }, { status: 400 });
    return Response.json(await checkIngest(run, tweet, Number(q.get("n") ?? 200)));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
