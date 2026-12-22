import { findSite, takeSiteNotes } from "../lib/site";
import { findContact, takeFinderNotes } from "../lib/finder";
import { writePitch } from "../lib/pitch";
import { sendPitch, sendReport, type Draft } from "../lib/mail";
import { isBlocked, isExcludedDomain, sleep } from "../lib/util";
import { alreadyEmailed, claim, release } from "../lib/dedupe";
import { launchesCol, type LaunchDoc } from "../lib/db";

// Daily send via Resend:  /api/cron
// Works only through TODAY'S list (stored by api/fetch). Each run claims pending launches from Mongo (atomically, so crons never overlap), prepares and sends them.
const MIN_FIT = Number(process.env.MIN_FIT ?? 7);
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN ?? 20); // per run
const CONCURRENCY = Number(process.env.PREPARE_CONCURRENCY ?? 4);
const START_BUDGET_MS = Number(process.env.START_BUDGET_MS ?? 190_000); // stop claiming new launches after this
const PER_LAUNCH_MS = Number(process.env.PER_LAUNCH_MS ?? 75_000);

async function claimNext(): Promise<LaunchDoc | null> {
  const col = await launchesCol();
  const today = new Date().toISOString().slice(0, 10);
  const stale = new Date(Date.now() - 15 * 60_000); // a crashed run's "processing" launches get retried
  return col.findOneAndUpdate(
    { listDate: today, $or: [{ status: "pending" }, { status: "processing", lockedAt: { $lt: stale } }] },
    { $set: { status: "processing", lockedAt: new Date() } },
    { sort: { votesCount: -1 }, returnDocument: "after" },
  );
}

async function finish(id: string, set: Partial<LaunchDoc>) {
  await (await launchesCol()).updateOne({ _id: id }, { $set: set });
}

type Outcome = { kind: "sent"; d: Draft; id: string } | { kind: "skip"; reason: string } | { kind: "fail"; d: Draft; error: string };

async function handle(doc: LaunchDoc, ctl: { cancelled: boolean; reserve: () => boolean }): Promise<Outcome> {
  const site = doc.site ?? (await findSite(doc));
  if (!site) return { kind: "skip", reason: "no_site" };
  const contact = doc.email ? { email: doc.email, source: "cached", text: "" } : await findContact(site);
  if (!contact) return { kind: "skip", reason: "no_email" };
  const email = contact.email.toLowerCase();
  await finish(doc._id, { site, email });

  if (isBlocked(email)) return { kind: "skip", reason: "blocklisted" };
  if (await alreadyEmailed(email)) return { kind: "skip", reason: "already_emailed" };
  // Twitter/Reddit only (Product Hunt docs have no source)
  if (doc.source && isExcludedDomain(email)) return { kind: "skip", reason: "excluded_tld" };
  const pitch = await writePitch(doc, contact.text);
  if (pitch.fit_score < MIN_FIT) return { kind: "skip", reason: "low_fit" };

  const d: Draft = { launch: doc, to: email, source: `${contact.source} @ ${site}`, ...pitch };
  if (ctl.cancelled) return { kind: "skip", reason: "launch_timeout" };
  if (!ctl.reserve()) return { kind: "skip", reason: "__quota" };
  if (!(await claim(email, doc._id))) return { kind: "skip", reason: "already_emailed" };
  try {
    const id = await sendPitch(d);
    console.log(JSON.stringify({ event: "sent", to: email, launch: doc.name, id }));
    return { kind: "sent", d, id };
  } catch (e) {
    await release(email);
    return { kind: "fail", d, error: (e as Error).message };
  }
}

export async function GET(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const runStart = Date.now();
  const sent: { d: Draft; id: string }[] = [];
  const failed: { d: Draft; error: string }[] = [];
  const skips: Record<string, number> = {};
  const errors: string[] = [];
  let reserved = 0;
  let quotaHit = false;
  const reserve = () => (reserved < MAX_PER_RUN ? (reserved++, true) : ((quotaHit = true), false));

  try {
    const worker = async () => {
      while (!quotaHit && Date.now() - runStart < START_BUDGET_MS) {
        const doc = await claimNext();
        if (!doc) return;
        const ctl = { cancelled: false, reserve };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<Outcome>((res) => {
          timer = setTimeout(() => ((ctl.cancelled = true), res({ kind: "skip", reason: "launch_timeout" })), PER_LAUNCH_MS);
        });
        let out: Outcome;
        try {
          out = await Promise.race([handle(doc, ctl), timeout]);
        } catch (e) {
          out = { kind: "skip", reason: `error` };
          errors.push(`${doc.name}: ${(e as Error).message}`);
        } finally {
          clearTimeout(timer);
        }

        if (out.kind === "sent") {
          sent.push(out);
          await finish(doc._id, { status: "sent", messageId: out.id, sentAt: new Date(), reason: undefined });
          await sleep(2000);
        } else if (out.kind === "fail") {
          failed.push(out);
          errors.push(`send ${out.d.to}: ${out.error}`);
          await finish(doc._id, { status: "failed", reason: out.error.slice(0, 200) });
        } else if (out.reason === "__quota") {
          await finish(doc._id, { status: "pending" }); // put back for the next provider/run
        } else {
          skips[out.reason] = (skips[out.reason] ?? 0) + 1;
          await finish(doc._id, { status: "skipped", reason: out.reason });
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    const pending = await (await launchesCol()).countDocuments({ status: "pending" });
    const lines = [
      `Sent: ${sent.length}   Failed: ${failed.length}   Still pending in DB: ${pending}`,
      `Skipped: ${JSON.stringify(skips)}`,
      `Elapsed: ${Math.round((Date.now() - runStart) / 1000)}s of 300s`,
    ];
    sent.forEach(({ d, id }, i) =>
      lines.push("", `#${i + 1} ${d.launch.name} -> ${d.to} [${d.source}]`, `Subject: ${d.subject}`, `Message id: ${id}`),
    );
    failed.forEach(({ d, error }) => lines.push("", `FAILED ${d.launch.name} -> ${d.to}: ${error}`));
    if (errors.length) lines.push("", "=== ERRORS ===", ...[...new Set(errors)].slice(0, 5));
    const notes = [...takeSiteNotes(), ...takeFinderNotes()];
    if (notes.length) lines.push("", "=== LOOKUP NOTES ===", ...notes.slice(0, 40));
    try {
      await sendReport(`[Outreach] ${sent.length} sent, ${failed.length} failed`, lines.join("\n"));
    } catch (e) {
      console.error("report failed:", (e as Error).message);
    }
    return Response.json({ sent: sent.length, failed: failed.length, skips, pending, errors: [...new Set(errors)].slice(0, 5) });
  } catch (e) {
    const msg = (e as Error).message;
    console.error("send failed:", msg);
    try {
      await sendReport(`[Outreach] RUN FAILED`, msg);
    } catch {}
    return Response.json({ error: msg }, { status: 500 });
  }
}
