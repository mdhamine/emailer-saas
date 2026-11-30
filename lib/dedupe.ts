import { createClient } from "redis";
import { getDomain } from "tldts";

// Free-mail providers: dedupe by exact address, since the domain says nothing about the company.
const FREE = new Set(["gmail.com", "outlook.com", "yahoo.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com"]);

// Already emailed before Redis dedupe existed. Never email these again.
const PREVIOUSLY_EMAILED = new Set([
  "depost.ai",
  "ixian.au",
  "chickytutor.com",
  "ploid.ai",
  "arbitrica.com",
  "rankthesearch.com",
  "roadcube.com",
  "stacktrace.ai",
  "overads.io",
]);

function isHardcoded(email: string): boolean {
  const domain = getDomain(email.trim().toLowerCase().split("@").pop() ?? "");
  return !!domain && PREVIOUSLY_EMAILED.has(domain);
}

// Loosely typed on purpose: node-redis' generic client types differ between versions and can fail the build.
let client: any = null;

// Opt-in escape hatch: ALLOW_NO_REDIS=true lets the tool run without REDIS_URL. Then only the hardcoded list
// and an in-memory set (this server process only) protect against duplicates, so the same company
// could be emailed again on a later day. Set REDIS_URL for real protection.
const noRedisMode = () => !process.env.REDIS_URL && process.env.ALLOW_NO_REDIS === "true";
const memory = new Set<string>();

// Reused across warm invocations; created lazily on first use.
async function redis(): Promise<any> {
  if (!client) {
    // Fail closed: without Redis we can't guarantee no duplicate emails, so refuse to send.
    // (Without a URL, node-redis would retry localhost forever and hang the whole run.)
    if (!process.env.REDIS_URL) throw new Error("REDIS_URL is not set");
    const c: any = createClient({
      url: process.env.REDIS_URL,
      socket: { connectTimeout: 5000, reconnectStrategy: false },
    });
    c.on("error", (e: Error) => console.error("redis:", e.message));
    await c.connect();
    client = c;
  }
  return client;
}

function keyFor(email: string): string | null {
  const e = email.trim().toLowerCase();
  const domain = getDomain(e.split("@").pop() ?? "");
  if (!domain) return null;
  return FREE.has(domain) ? `emailed:addr:${e}` : `emailed:domain:${domain}`;
}

// Cheap read-only check (use before spending time on pitch writing).
export async function alreadyEmailed(email: string): Promise<boolean> {
  if (isHardcoded(email)) return true;
  const key = keyFor(email);
  if (!key) return true; // unparseable address: skip it
  if (noRedisMode()) return memory.has(key);
  return (await (await redis()).exists(key)) === 1;
}

// Atomically reserve this company/address BEFORE sending. Returns true only for the first caller,
// so two launches from the same domain can never both send, even within one run.
export async function claim(email: string): Promise<boolean> {
  if (isHardcoded(email)) return false;
  const key = keyFor(email);
  if (!key) return false;
  if (noRedisMode()) {
    if (memory.has(key)) return false;
    memory.add(key);
    return true;
  }
  const r = await (await redis()).sendCommand(["SET", key, new Date().toISOString(), "NX"]);
  return r === "OK";
}

// Undo a claim if the send fails, so the company isn't blocked forever by an email that never went out.
export async function release(email: string): Promise<void> {
  const key = keyFor(email);
  if (!key) return;
  if (noRedisMode()) {
    memory.delete(key);
    return;
  }
  await (await redis()).del(key);
}
