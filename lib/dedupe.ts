import { MongoClient, type Collection } from "mongodb";
import { getDomain } from "tldts";

// Free-mail providers: dedupe by exact address, since the domain says nothing about the company.
const FREE = new Set(["gmail.com", "outlook.com", "yahoo.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com"]);

// Companies already emailed before MongoDB was added. Never email these again.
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
  "postmount.app",
  "nextcloud.com",
  "bublr.ai",
  "contentin.io",
  "aide.app",
  "munito.ai",
  "glm54.com",
  "geticonjar.com",
  "skillland.io",
  "nashra.ai",
  "voicecursor.ai",
  "yalqen.com",
  "koma.so",
  "openai.com",
  "argus.com",
  "playlingo.app",
  "bytecompress.com",
  "getmagi2.com",
  "shorturl.com",
  "sencillo.co",
  "tryaloud.app",
  "solviads.com",
  "babya.app",
  "reg.ai",
  "kodare.app",
  "signalmixer.com",
  "unwritten.co",
  "rankitect.com",
  "mellow.io",
  "onore.io",
  "scholar.com",
  "blackfriday.com",
  "skoppe.com",
  "hushtrail.app",
  "sweprep.com",
]);

// Free-mail addresses already emailed (matched by exact address, never by domain).
const PREVIOUSLY_EMAILED_ADDRS = new Set([
  "skarpovdeveloper@gmail.com",
  "bhattattreya@gmail.com",
  "jeetdigital09@gmail.com",
  "georgi.my.business@gmail.com",
]);

function isHardcoded(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (PREVIOUSLY_EMAILED_ADDRS.has(e)) return true;
  const domain = getDomain(e.split("@").pop() ?? "");
  return !!domain && PREVIOUSLY_EMAILED.has(domain);
}

type EmailedDoc = { _id: string; email: string; domain: string; createdAt: Date };

// Cached across invocations so warm serverless instances reuse one connection.
let collectionPromise: Promise<Collection<EmailedDoc>> | null = null;

function getCollection(): Promise<Collection<EmailedDoc>> {
  if (!collectionPromise) {
    const url = process.env.MONGODB_URL;
    if (!url) throw new Error("Missing env var MONGODB_URL");
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 8000, maxPoolSize: 5 });
    collectionPromise = client
      .connect()
      // Uses the database named in the URL; falls back to "ph_outreach" if the URL has none.
      .then((c) => {
        let dbName = "ph_outreach";
        try {
          const path = new URL(url).pathname.replace(/^\//, "");
          if (path) dbName = path;
        } catch {
          /* keep default */
        }
        return c.db(dbName).collection<EmailedDoc>("emailed");
      })
      .catch((e) => {
        collectionPromise = null; // allow a retry on the next call
        throw e;
      });
  }
  return collectionPromise;
}

// Company domain, or the exact address for free-mail providers.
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
  const col = await getCollection();
  return (await col.findOne({ _id: key }, { projection: { _id: 1 } })) !== null;
}

// Reserve this company/address BEFORE sending. Returns true only for the first caller, ever.
// _id is unique, so the insert is atomic: two parallel runs can never both succeed.
export async function claim(email: string): Promise<boolean> {
  if (isHardcoded(email)) return false;
  const key = keyFor(email);
  if (!key) return false;
  const e = email.trim().toLowerCase();
  try {
    const col = await getCollection();
    await col.insertOne({
      _id: key,
      email: e,
      domain: getDomain(e.split("@").pop() ?? "") ?? "",
      createdAt: new Date(),
    });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false; // duplicate key: already emailed
    // Can't verify against the database: do NOT send.
    console.error(JSON.stringify({ event: "dedupe_claim_error", email: e, error: (err as Error).message }));
    return false;
  }
}

// Undo a claim if the send fails, so the company isn't blocked by an email that never went out.
export async function release(email: string): Promise<void> {
  const key = keyFor(email);
  if (!key) return;
  try {
    const col = await getCollection();
    await col.deleteOne({ _id: key });
  } catch (err) {
    console.error(JSON.stringify({ event: "dedupe_release_error", email, error: (err as Error).message }));
  }
}
