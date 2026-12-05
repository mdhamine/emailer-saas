import { MongoClient, type Collection } from "mongodb";
import type { Launch } from "./producthunt";
import { env } from "./util";

export type LaunchDoc = Launch & {
  _id: string; // PH launch id, or "tw:<reply id>" for Twitter replies
  day: string; // UTC day the launch happened on, YYYY-MM-DD
  listDate: string; // UTC day it was fetched = the "today's list" the cron works through
  status: "pending" | "processing" | "sent" | "skipped" | "failed";
  fetchedAt: Date;
  source?: string; // "twitter" for reply-sourced docs, absent for Product Hunt
  lockedAt?: Date;
  site?: string;
  email?: string;
  reason?: string;
  messageId?: string;
  sentAt?: Date;
};

export type SentDoc = { _id?: unknown; key: string; email: string; launchId: string; at: Date };

// Serverless: reuse one connection across warm invocations.
const g = globalThis as unknown as { _mongo?: Promise<MongoClient>; _indexes?: Promise<unknown> };

async function db() {
  g._mongo ??= new MongoClient(process.env.MONGODB_URI ?? env("MONGODB_URL")).connect();
  const client = await g._mongo;
  const d = client.db(process.env.MONGODB_DB ?? "ph_outreach");
  g._indexes ??= Promise.all([
    d.collection("launches").createIndex({ listDate: -1, status: 1, votesCount: -1 }),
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
