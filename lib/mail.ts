import type { Launch } from "./producthunt";
import { env } from "./util";

const SENDER_URL = "https://api.sender.net/v2/message/send";


export type Draft = {
  launch: Launch;
  to: string;
  source: string;
  fit_score: number;
  subject: string;
  body: string;
  reason: string;
};

function replyAddress(): string {
  return process.env.REPLY_TO || env("FROM_EMAIL");
}

async function senderSend(payload: Record<string, unknown>): Promise<string> {
  const res = await fetch(SENDER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env("SENDER_API_KEY").trim()}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Sender ${res.status}: ${text.slice(0, 300)}`);
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* keep empty */
  }
  if (data.success === false) throw new Error(`Sender: ${text.slice(0, 300)}`);
  return data.emailId ?? "unknown";
}

const from = () => ({ email: env("FROM_EMAIL"), name: env("SENDER_NAME") });

export async function sendPitch(d: Draft): Promise<string> {
  return senderSend({
    from: from(),
    to: { email: d.to },
    subject: d.subject,
    text: d.body,
    headers: { "Reply-To": replyAddress() },
  });
}

// Run report: one email to yourself after every run (what was sent, what failed, why things were skipped).
export async function sendReport(subject: string, text: string): Promise<void> {
  await senderSend({
    from: from(),
    to: { email: env("OWNER_EMAIL") },
    subject,
    text,
  });
}
