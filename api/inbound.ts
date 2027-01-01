import { Resend } from "resend";
import { handleReply } from "../lib/replies";
import { env } from "../lib/util";

// Resend webhook (event: email.received). Requests are verified with the webhook's signing secret.
// A 500 makes Resend retry later, so a temporary Groq or Mongo failure doesn't lose a reply.
export async function POST(req: Request): Promise<Response> {
  const resend = new Resend(env("RESEND_API_KEY"));
  const payload = await req.text();
  let event: any;
  try {
    event = resend.webhooks.verify({
      payload,
      headers: {
        id: req.headers.get("svix-id") ?? "",
        timestamp: req.headers.get("svix-timestamp") ?? "",
        signature: req.headers.get("svix-signature") ?? "",
      },
      webhookSecret: env("RESEND_WEBHOOK_SECRET"),
    });
  } catch {
    return Response.json({ error: "bad signature" }, { status: 401 });
  }
  if (event.type !== "email.received") return Response.json({ result: "ignored" });

  try {
    const { data, error } = await resend.emails.receiving.get(event.data.email_id);
    if (error || !data) throw new Error(`resend: ${error?.message ?? "email not found"}`);
    const headers = Object.fromEntries(Object.entries(data.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const result = await handleReply({
      id: event.data.email_id,
      from: (data.from.match(/<([^>]+)>/)?.[1] ?? data.from).trim().toLowerCase(),
      subject: data.subject ?? "",
      messageId: data.message_id,
      text: data.text || (data.html ?? "").replace(/<blockquote[\s\S]*<\/blockquote>/gi, "").replace(/<br\s*\/?>|<\/(p|div)>/gi, "\n").replace(/<[^>]+>/g, ""),
      headers,
    });
    console.log(JSON.stringify({ event: "reply", emailId: event.data.email_id, result }));
    return Response.json({ result });
  } catch (e) {
    console.error("inbound failed:", (e as Error).message);
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
