import { ingestTweet } from "../lib/ingest";

// Used by public/index.html. Open endpoint: no auth.
//   POST /api/add  { tweet: "https://x.com/u/status/123", n: 200 }
export async function POST(req: Request): Promise<Response> {
  try {
    const body: any = await req.json().catch(() => ({}));
    return Response.json(await ingestTweet(String(body.tweet ?? ""), Number(body.n ?? 200)));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
