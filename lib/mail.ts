import { Resend } from "resend";
import type { Launch } from "./producthunt";
import type { Provider } from "./db";
import { env } from "./util";

export const PROVIDERS: Provider[] = ["resend", "brevo", "mailjet"];

export type Draft = {
  launch: Launch;
  to: string;
  source: string;
  fit_score: number;
  subject: string;
  body: string;
  reason: string;
};

const resend = new Resend(process.env.RESEND_API_KEY);

// Each provider needs its own verified sender. FROM_EMAIL_BREVO etc. override FROM_EMAIL.
function fromFor(p: Provider): string {
  return process.env[`FROM_EMAIL_${p.toUpperCase()}`] || env("FROM_EMAIL");
}
function replyAddress(p: Provider): string {
  return process.env.REPLY_TO || fromFor(p);
}

// Every address we send from or receive at, so our own messages are never treated as a reply.
export function ownAddresses(): string[] {
  return [...PROVIDERS.map((p) => process.env[`FROM_EMAIL_${p.toUpperCase()}`]), process.env.FROM_EMAIL, process.env.REPLY_TO, process.env.IMAP_USER]
    .filter((a): a is string => !!a)
    .map((a) => a.trim().toLowerCase());
}

async function mustOk(r: Response, name: string): Promise<any> {
  const text = await r.text();
  if (!r.ok) throw new Error(`${name} ${r.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export type OutgoingEmail = {
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>; // e.g. In-Reply-To, so the email lands in the same thread
  idempotencyKey?: string; // Resend only: the same key is never sent twice within 24h
};

export function sendPitch(d: Draft, provider: Provider): Promise<string> {
  return sendEmail({ to: d.to, subject: d.subject, text: d.body }, provider);
}

export async function sendEmail(m: OutgoingEmail, provider: Provider): Promise<string> {
  const from = fromFor(provider);
  const name = env("SENDER_NAME");
  const replyTo = replyAddress(provider);

  if (provider === "resend") {
    const { data, error } = await resend.emails.send(
      { from: `${name} <${from}>`, to: m.to, replyTo, subject: m.subject, text: m.text, headers: m.headers },
      m.idempotencyKey ? { idempotencyKey: m.idempotencyKey } : undefined,
    );
    if (error) throw new Error(`resend: ${error.message}`);
    return data!.id;
  }

  if (provider === "brevo") {
    const j = await mustOk(
      await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": env("BREVO_API_KEY"), "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          sender: { name, email: from },
          to: [{ email: m.to }],
          replyTo: { email: replyTo },
          subject: m.subject,
          textContent: m.text,
          ...(m.headers ? { headers: m.headers } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      }),
      "brevo",
    );
    return String(j.messageId ?? "");
  }

  const auth = Buffer.from(`${env("MAILJET_API_KEY")}:${env("MAILJET_SECRET_KEY")}`).toString("base64");
  const j = await mustOk(
    await fetch("https://api.mailjet.com/v3.1/send", {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "content-type": "application/json" },
      body: JSON.stringify({
        Messages: [
          {
            From: { Email: from, Name: name },
            To: [{ Email: m.to }],
            ReplyTo: { Email: replyTo },
            Subject: m.subject,
            TextPart: m.text,
            ...(m.headers ? { Headers: m.headers } : {}),
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    }),
    "mailjet",
  );
  const r = j.Messages?.[0];
  if (r?.Status && r.Status !== "success") throw new Error(`mailjet: ${JSON.stringify(r.Errors ?? r).slice(0, 200)}`);
  return String(r?.To?.[0]?.MessageID ?? "");
}

// Run report to the owner, always through Resend.
export async function sendReport(subject: string, text: string): Promise<void> {
  const { error } = await resend.emails.send({
    from: `${env("SENDER_NAME")} <${fromFor("resend")}>`,
    to: env("OWNER_EMAIL"),
    subject,
    text,
  });
  if (error) throw new Error(error.message);
}
