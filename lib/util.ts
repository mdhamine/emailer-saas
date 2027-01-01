import { getPublicSuffix } from "tldts";

export function env(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`Missing env var ${key}`);
  return v;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const blocklist = (process.env.BLOCKLIST ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

export function isBlocked(email: string): boolean {
  const e = email.toLowerCase();
  const domain = e.split("@")[1];
  return blocklist.some((b) => b === e || b === domain || b === `@${domain}`);
}

// Only send to these TLDs. Override with ALLOWED_TLDS=ai,com,co,app in env.
const allowedTlds = (process.env.ALLOWED_TLDS ?? "ai,com,co,app")
  .split(",")
  .map((s) => s.trim().toLowerCase().replace(/^\./, ""))
  .filter(Boolean);

// Uses the public suffix, so "foo.co.uk" (suffix "co.uk") does NOT match ".co".
export function isAllowedTld(email: string): boolean {
  const host = email.trim().toLowerCase().split("@").pop() ?? "";
  const suffix = getPublicSuffix(host);
  return !!suffix && allowedTlds.includes(suffix);
}

const EXCLUDED_TLDS = [".in", ".net", ".online", ".io", ".xyz", ".me", ".co.uk", ".uk"];

export function isExcludedDomain(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@").pop() ?? "";
  return EXCLUDED_TLDS.some((tld) => domain.endsWith(tld));
}

// Skip gmail/outlook addresses unless the startup's own site is a .ai domain.
export function isExcludedFreeMail(email: string, site: string): boolean {
  if (!/@(gmail|outlook)\.com$/i.test(email.trim())) return false;
  try {
    return !new URL(site).hostname.toLowerCase().endsWith(".ai");
  } catch {
    return true; // unreadable site URL: don't send
  }
}
