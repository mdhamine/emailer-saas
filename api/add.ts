import { startIngest, checkIngest } from "../lib/ingest";

// Used by public/index.html. Takes an X/Twitter post or a Reddit post. Open endpoint: no auth.
//   POST /api/add                      { url, n }  -> starts the run, returns { source, runId, tweetId, n }
//   GET  /api/add?source=..&run=ID&tweet=ID&n=200  -> { done:false, status } or { done:true, replies, withSite, inserted }
export async function POST(req: Request): Promise<Response> {
  try {
    const body: any = await req.json().catch(() => ({}));
    return Response.json(await startIngest(String(body.url ?? body.tweet ?? "").trim(), Number(body.n ?? 200)));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: Request): Promise<Response> {
  try {
    const q = new URL(req.url).searchParams;
    const source = q.get("source") === "reddit" ? "reddit" : "twitter";
    const run = q.get("run");
    const tweet = q.get("tweet") ?? "";
    if (!run || (source === "twitter" && !tweet)) {
      return Response.json({ error: "run (and tweet, for Twitter) are required" }, { status: 400 });
    }
    return Response.json(await checkIngest(source, run, tweet, Number(q.get("n") ?? 200)));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
