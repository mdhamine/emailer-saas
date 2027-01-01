import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { env } from "./util";

export type IncomingReply = { messageId: string; from: string; subject: string; text: string; references: string[] };

// Out-of-office notices, ticket systems, mailing lists and bounces.
function isAutomatic(headers: Map<string, unknown>, from: string): boolean {
  const auto = String(headers.get("auto-submitted") ?? "no").toLowerCase();
  return (
    !auto.startsWith("no") ||
    headers.has("x-autoreply") ||
    headers.has("x-autorespond") ||
    headers.has("list-id") ||
    headers.has("list") || // mailparser groups List-* headers under "list"
    /^(bulk|junk|list|auto_reply)$/i.test(String(headers.get("precedence") ?? "")) ||
    /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(from)
  );
}

/**
 * Reads recent INBOX messages whose subject passes `wanted`. Read-only: nothing is marked as read.
 * Messages you already answered by hand are left out.
 */
export async function readReplies(wanted: (subject: string) => boolean, days: number): Promise<IncomingReply[]> {
  const client = new ImapFlow({
    host: env("IMAP_HOST"),
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: process.env.IMAP_SECURE !== "false",
    auth: { user: env("IMAP_USER"), pass: env("IMAP_PASSWORD") },
    logger: false,
    connectionTimeout: 20_000,
    socketTimeout: 60_000,
  });
  client.on("error", (e: Error) => console.error("imap:", e.message)); // without a listener this would crash the function
  await client.connect();
  try {
    await client.mailboxOpen("INBOX", { readOnly: true });
    const uids = (await client.search({ since: new Date(Date.now() - days * 86_400_000) }, { uid: true })) || [];
    if (!uids.length) return [];

    const matches: number[] = [];
    for await (const m of client.fetch(uids, { uid: true, envelope: true, flags: true }, { uid: true })) {
      if (!m.flags?.has("\\Answered") && wanted(m.envelope?.subject ?? "")) matches.push(m.uid);
    }

    const out: IncomingReply[] = [];
    for (const uid of matches) {
      const m = await client.fetchOne(String(uid), { source: { maxLength: 1_000_000 } }, { uid: true });
      if (!m || !m.source) continue;
      const mail = await simpleParser(m.source);
      const from = mail.from?.value[0]?.address?.toLowerCase();
      if (!from || !mail.messageId || isAutomatic(mail.headers, from)) continue;
      const refs = mail.references ?? [];
      out.push({
        messageId: mail.messageId,
        from,
        subject: mail.subject ?? "",
        text: mail.text ?? "",
        references: Array.isArray(refs) ? refs : [refs],
      });
    }
    return out;
  } finally {
    await client.logout().catch(() => client.close());
  }
}
