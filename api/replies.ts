import { FOLLOWUP_BODY } from "../lib/followup";
import { readReplies } from "../lib/inbox";
import { sendReport } from "../lib/mail";
import { looksLikePitchReply } from "../lib/pitch";
import { handleReply, type Handled } from "../lib/replies";
import type { ReplyStatus } from "../lib/db";

// Reads the inbox and sends the predefined follow-up (lib/followup.ts) to people who answered a pitch with a yes.
//   GET /api/replies   (Authorization: Bearer CRON_SECRET)
const LOOKBACK_DAYS = Number(process.env.REPLY_LOOKBACK_DAYS ?? 3);
const BUDGET_MS = 230_000; // stop before Vercel's 300s limit; the next run picks up the rest

const LABEL: Record<ReplyStatus, string> = {
  sent: "YES, follow-up sent",
  preview: "YES, follow-up NOT sent (preview)",
  no: "No, nothing sent",
  unclear: "UNCLEAR, nothing sent. Please answer this one yourself",
  already_sent: "YES again, the follow-up already went out",
  blocked: "On the blocklist, nothing sent",
  failed: "YES, but sending FAILED (tried up to 3 times)",
  unconfirmed: "YES, but the mail provider timed out. Check whether the follow-up went out",
  processing: "In progress",
};

export async function GET(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  const missing = ["IMAP_HOST", "IMAP_USER", "IMAP_PASSWORD"].filter((k) => !process.env[k]);
  if (missing.length) return Response.json({ skipped: `not set up, missing ${missing.join(", ")}` });

  const why = !FOLLOWUP_BODY.trim() ? "the text in lib/followup.ts is empty" : process.env.DRY_RUN === "true" ? "DRY_RUN=true" : null;
  const live = !why;
  const start = Date.now();
  const handled: Handled[] = [];
  const errors: string[] = [];
  try {
    for (const r of await readReplies(looksLikePitchReply, LOOKBACK_DAYS)) {
      if (Date.now() - start > BUDGET_MS) break;
      try {
        const h = await handleReply(r, live);
        if (h) handled.push(h);
      } catch (e) {
        errors.push(`${r.from}: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    errors.push(`inbox: ${(e as Error).message}`);
  }

  if (handled.length || errors.length) {
    const lines = why ? [`Preview only, no follow-ups are sent: ${why}.`] : [];
    for (const h of handled) {
      lines.push("", `${h.launch} <- ${h.from}`, LABEL[h.status] + (h.status === "failed" ? `: ${h.detail}` : ""), `They wrote: ${h.text.slice(0, 500)}`);
    }
    if (errors.length) lines.push("", "=== ERRORS ===", ...errors.slice(0, 5));
    const sent = handled.filter((h) => h.status === "sent").length;
    try {
      await sendReport(`[Outreach/replies] ${handled.length} replies, ${sent} follow-ups sent`, lines.join("\n").trim());
    } catch (e) {
      console.error("report failed:", (e as Error).message);
    }
  }
  const counts: Record<string, number> = {};
  for (const h of handled) counts[h.status] = (counts[h.status] ?? 0) + 1;
  return Response.json({ live, handled: handled.length, counts, errors: errors.slice(0, 5) }, { status: errors.length ? 500 : 200 });
}
