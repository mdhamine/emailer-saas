import { getDomain } from "tldts";
import { sentCol, type Provider } from "./db";

// Free-mail providers: dedupe by exact address, since the domain says nothing about the company.
const FREE = new Set(["gmail.com", "outlook.com", "yahoo.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com"]);

// Companies emailed before the Mongo `sent` collection existed.
const PREVIOUSLY_EMAILED = new Set([
  "depost.ai", "ixian.au", "chickytutor.com", "ploid.ai", "arbitrica.com",
  "rankthesearch.com", "roadcube.com", "stacktrace.ai", "overads.io",
]);

export function keyFor(email: string): string | null {
  const e = email.trim().toLowerCase();
  const domain = getDomain(e.split("@").pop() ?? "");
  if (!domain) return null;
  return FREE.has(domain) ? `addr:${e}` : `domain:${domain}`;
}

function isHardcoded(email: string): boolean {
  const domain = getDomain(email.trim().toLowerCase().split("@").pop() ?? "");
  return !!domain && PREVIOUSLY_EMAILED.has(domain);
}

export async function alreadyEmailed(email: string): Promise<boolean> {
  if (isHardcoded(email)) return true;
  const key = keyFor(email);
  if (!key) return true;
  return !!(await (await sentCol()).findOne({ key }));
}

// Atomic reservation via the unique index on `key`. True only for the first caller, ever.
export async function claim(email: string, provider: Provider, launchId: string): Promise<boolean> {
  if (isHardcoded(email)) return false;
  const key = keyFor(email);
  if (!key) return false;
  try {
    await (await sentCol()).insertOne({ key, email: email.toLowerCase(), provider, launchId, at: new Date() });
    return true;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false;
    throw e;
  }
}

// Undo a claim if the send fails.
export async function release(email: string): Promise<void> {
  const key = keyFor(email);
  if (key) await (await sentCol()).deleteOne({ key });
}
