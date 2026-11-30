import { getDomain } from "tldts";

// Free-mail providers: dedupe by exact address, since the domain says nothing about the company.
const FREE = new Set(["gmail.com", "outlook.com", "yahoo.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com"]);

// Companies already emailed. Never email these again. Add new domains here (or use the BLOCKLIST env var).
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

// No database: this only protects against duplicates inside one server process (so two launches from the
// same company in one run never both send). A company that launches again on a later day can be pitched
// again, so put anyone you've contacted in PREVIOUSLY_EMAILED above or in the BLOCKLIST env var.
const memory = new Set<string>();

function keyFor(email: string): string | null {
  const e = email.trim().toLowerCase();
  const domain = getDomain(e.split("@").pop() ?? "");
  if (!domain) return null;
  return FREE.has(domain) ? `addr:${e}` : `domain:${domain}`;
}

// Cheap read-only check (use before spending time on pitch writing).
export async function alreadyEmailed(email: string): Promise<boolean> {
  if (isHardcoded(email)) return true;
  const key = keyFor(email);
  if (!key) return true; // unparseable address: skip it
  return memory.has(key);
}

// Reserve this company/address BEFORE sending. Returns true only for the first caller.
export async function claim(email: string): Promise<boolean> {
  if (isHardcoded(email)) return false;
  const key = keyFor(email);
  if (!key) return false;
  if (memory.has(key)) return false;
  memory.add(key);
  return true;
}

// Undo a claim if the send fails, so the company isn't blocked by an email that never went out.
export async function release(email: string): Promise<void> {
  const key = keyFor(email);
  if (key) memory.delete(key);
}
