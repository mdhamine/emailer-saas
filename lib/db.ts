import { MongoClient, type Collection } from "mongodb";
import type { Launch } from "./producthunt";
import { env } from "./util";

export type Provider = "resend" | "brevo" | "mailjet";

export type LaunchDoc = Launch & {
  _id: string; // PH launch id
  day: string; // UTC day the launch belongs to, YYYY-MM-DD
  status: "pending" | "processing" | "sent" | "skipped" | "failed";
  fetchedAt: Date;
  provider?: Provider;
  lockedAt?: Date;
  site?: string;
  email?: string;
  reason?: string;
  messageId?: string;
  sentAt?: Date;
};

export type SentDoc = { _id?: unknown; key: string; email: string; provider: Provider; launchId: string; at: Date; followupAt?: Date };

export type ReplyStatus = "processing" | "sent" | "preview" | "no" | "unclear" | "already_sent" | "blocked" | "failed" | "unconfirmed";
export type ReplyDoc = {
  _id: string; // Message-ID of the incoming email
  from: string;
  launchId: string;
  status: ReplyStatus;
  attempts: number;
  at: Date;
  detail?: string;
};

// Serverless: reuse one connection across warm invocations.
const g = globalThis as unknown as { _mongo?: Promise<MongoClient>; _indexes?: Promise<unknown> };

async function db() {
  g._mongo ??= new MongoClient(env("MONGODB_URI")).connect();
  const client = await g._mongo;
  const d = client.db(process.env.MONGODB_DB ?? "ph_outreach");
  g._indexes ??= Promise.all([
    d.collection("launches").createIndex({ status: 1, day: -1, votesCount: -1 }),
    d.collection("sent").createIndex({ key: 1 }, { unique: true }),
  ]);
  await g._indexes;
  return d;
}

export async function launchesCol(): Promise<Collection<LaunchDoc>> {
  return (await db()).collection<LaunchDoc>("launches");
}
export async function sentCol(): Promise<Collection<SentDoc>> {
  return (await db()).collection<SentDoc>("sent");
}
export async function repliesCol(): Promise<Collection<ReplyDoc>> {
  return (await db()).collection<ReplyDoc>("replies");
}
