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

async function mustOk(r: Response, name: string): Promise<any> {
  const text = await r.text();
  if (!r.ok) throw new Error(`${name} ${r.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function sendPitch(d: Draft, provider: Provider): Promise<string> {
  const from = fromFor(provider);
  const name = env("SENDER_NAME");
  const replyTo = replyAddress(provider);

  if (provider === "resend") {
    const { data, error } = await resend.emails.send({
      from: `${name} <${from}>`, to: d.to, replyTo, subject: d.subject, text: d.body,
    });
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
          to: [{ email: d.to }],
          replyTo: { email: replyTo },
          subject: d.subject,
          textContent: d.body,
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
            To: [{ Email: d.to }],
            ReplyTo: { Email: replyTo },
            Subject: d.subject,
            TextPart: d.body,
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    }),
    "mailjet",
  );
  const m = j.Messages?.[0];
  if (m?.Status && m.Status !== "success") throw new Error(`mailjet: ${JSON.stringify(m.Errors ?? m).slice(0, 200)}`);
  return String(m?.To?.[0]?.MessageID ?? "");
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
