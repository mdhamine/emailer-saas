import { Resend } from "resend";
import type { Launch } from "./producthunt";
import { env } from "./util";

export type Provider = "resend" | "brevo" | "mailjet";

export type Draft = {
  launch: Launch;
  to: string;
  source: string;
  fit_score: number;
  subject: string;
  body: string;
  reason: string;
};

// Each provider can have its own verified sender address:
// FROM_EMAIL_RESEND, FROM_EMAIL_BREVO, FROM_EMAIL_MAILJET. Falls back to FROM_EMAIL.
const fromEmail = (p: Provider) => process.env[`FROM_EMAIL_${p.toUpperCase()}`] || env("FROM_EMAIL");
const replyAddress = (p: Provider) => process.env.REPLY_TO || fromEmail(p);

async function post(url: string, headers: Record<string, string>, payload: unknown, label: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${label} ${res.status}: ${text.slice(0, 300)}`);
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* empty or non-JSON body */
  }
  return { data, res };
}

type Msg = { to: string; subject: string; text: string; replyTo?: string };

async function deliver(p: Provider, m: Msg): Promise<string> {
  const name = env("SENDER_NAME");
  const from = fromEmail(p);

  if (p === "resend") {
    const resend = new Resend(env("RESEND_API_KEY").trim());
    const { data, error } = await resend.emails.send({
      from: `${name} <${from}>`,
      to: m.to,
      replyTo: m.replyTo,
      subject: m.subject,
      text: m.text,
    });
    if (error) throw new Error(`Resend: ${error.message}`);
    return data!.id;
  }

  if (p === "brevo") {
    const { data } = await post(
      "https://api.brevo.com/v3/smtp/email",
      { "api-key": env("BREVO_API_KEY").trim() },
      {
        sender: { name, email: from },
        to: [{ email: m.to }],
        ...(m.replyTo ? { replyTo: { email: m.replyTo } } : {}),
        subject: m.subject,
        textContent: m.text,
      },
      "Brevo",
    );
    return data.messageId ?? "unknown";
  }

  // mailjet.com: Send API v3.1, HTTP Basic auth with "API key : Secret key"
  const auth = Buffer.from(`${env("MAILJET_API_KEY").trim()}:${env("MAILJET_SECRET_KEY").trim()}`).toString("base64");
  const { data } = await post(
    "https://api.mailjet.com/v3.1/send",
    { Authorization: `Basic ${auth}` },
    {
      Messages: [
        {
          From: { Email: from, Name: name },
          To: [{ Email: m.to }],
          ...(m.replyTo ? { ReplyTo: { Email: m.replyTo } } : {}),
          Subject: m.subject,
          TextPart: m.text,
        },
      ],
    },
    "Mailjet",
  );
  const msg = data?.Messages?.[0];
  // Mailjet can answer with a per-message error inside the response body
  if (msg?.Status && msg.Status !== "success") {
    throw new Error(`Mailjet: ${JSON.stringify(msg.Errors ?? msg).slice(0, 300)}`);
  }
  return String(msg?.To?.[0]?.MessageID ?? msg?.To?.[0]?.MessageUUID ?? "unknown");
}

export async function sendPitch(d: Draft, p: Provider): Promise<string> {
  return deliver(p, { to: d.to, subject: d.subject, text: d.body, replyTo: replyAddress(p) });
}

// Run report to yourself, sent through the same provider as the run.
export async function sendReport(p: Provider, subject: string, text: string): Promise<void> {
  await deliver(p, { to: env("OWNER_EMAIL"), subject, text });
}
