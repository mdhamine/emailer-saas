import { launchesCol, repliesCol, sentCol, type LaunchDoc, type ReplyDoc, type ReplyStatus, type SentDoc } from "./db";
import { classifyReply, newText } from "./classify";
import { keyFor } from "./dedupe";
import { followupText } from "./followup";
import type { IncomingReply } from "./inbox";
import { ownAddresses, sendEmail } from "./mail";
import { pitchSubject, repliedSubject } from "./pitch";
import { isBlocked } from "./util";

const MAX_ATTEMPTS = 3;
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

type Pitched = { launch: LaunchDoc; sent: SentDoc };

// The subject must name a launch we pitched. The sender may differ from the address we wrote to,
// because founders often answer a hello@ email from their own account.
async function findPitched(r: IncomingReply): Promise<Pitched | null> {
  const subject = repliedSubject(r.subject);
  if (!subject) return null;
  const launches = await launchesCol();
  const sentTo = await sentCol();

  const key = keyFor(r.from);
  const bySender = key ? await sentTo.findOne({ key }) : null;
  if (bySender) {
    const launch = await launches.findOne({ _id: bySender.launchId });
    if (launch && norm(pitchSubject(launch.name)) === norm(subject)) return { launch, sent: bySender };
  }

  const name = subject.slice(0, subject.length - pitchSubject("").trim().length).trim();
  // Two launches with the same name: without a sender match we can't tell which one this is, so leave it alone.
  const named = await launches.find({ name, status: "sent" }).limit(2).toArray();
  if (named.length !== 1) return null;
  const sent = await sentTo.findOne({ launchId: named[0]._id });
  return sent ? { launch: named[0], sent } : null;
}

// Takes a message for this run. False if it was handled before (or another run has it now).
async function takeMessage(r: IncomingReply, launchId: string, live: boolean): Promise<boolean> {
  const retry: object[] = [
    { status: "processing", at: { $lt: new Date(Date.now() - 15 * 60_000) } }, // a crashed run
    { status: "failed", attempts: { $lt: MAX_ATTEMPTS } },
  ];
  if (live) retry.push({ status: "preview" });
  try {
    await (await repliesCol()).updateOne(
      { _id: r.messageId, $or: retry },
      { $set: { from: r.from, launchId, status: "processing", at: new Date() }, $inc: { attempts: 1 } },
      { upsert: true },
    );
    return true;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false;
    throw e;
  }
}

// One follow-up per company, ever, however many yeses they send.
async function claimFollowup(key: string): Promise<boolean> {
  const res = await (await sentCol()).updateOne({ key, followupAt: { $exists: false } }, { $set: { followupAt: new Date() } });
  return res.modifiedCount === 1;
}

export type Handled = { from: string; launch: string; status: ReplyStatus; text: string; detail?: string };

async function answer(r: IncomingReply, p: Pitched, text: string, live: boolean): Promise<{ status: ReplyStatus; detail?: string }> {
  if (isBlocked(r.from)) return { status: "blocked" };
  const verdict = await classifyReply(text, p.launch.name);
  if (verdict !== "yes") return { status: verdict };
  if (!live) return { status: "preview" };
  if (!(await claimFollowup(p.sent.key))) return { status: "already_sent" };
  try {
    const id = await sendEmail(
      {
        to: r.from,
        subject: `Re: ${pitchSubject(p.launch.name)}`,
        text: followupText(p.launch.name),
        headers: { "In-Reply-To": r.messageId, References: [...r.references, r.messageId].join(" ") },
        idempotencyKey: `followup/${p.launch._id}`,
      },
      p.sent.provider, // same sender as the first email
    );
    return { status: "sent", detail: id };
  } catch (e) {
    const err = e as Error;
    // After a timeout the email may have gone out, so keep the claim rather than risk sending it twice.
    if (err.name === "TimeoutError") return { status: "unconfirmed", detail: err.message };
    await (await sentCol()).updateOne({ key: p.sent.key }, { $unset: { followupAt: "" } });
    return { status: "failed", detail: err.message.slice(0, 200) };
  }
}

/** Handles one incoming message. null when it isn't a new reply to one of our pitches. */
export async function handleReply(r: IncomingReply, live: boolean): Promise<Handled | null> {
  if (ownAddresses().includes(r.from)) return null;
  const pitched = await findPitched(r);
  if (!pitched) return null;
  if (!(await takeMessage(r, pitched.launch._id, live))) return null;

  const text = newText(r.text, pitched.launch.name);
  const result = await answer(r, pitched, text, live);
  const set: Partial<ReplyDoc> = { status: result.status, ...(result.detail ? { detail: result.detail } : {}) };
  await (await repliesCol()).updateOne({ _id: r.messageId }, { $set: set });
  console.log(JSON.stringify({ event: "reply", from: r.from, launch: pitched.launch.name, ...result }));
  return { from: r.from, launch: pitched.launch.name, text, ...result };
}
