import { fetchLaunches, dayWindow, type Launch } from "../lib/producthunt";

import { findContact, takeFinderNotes } from "../lib/finder";
import { findSite, takeSiteNotes, LookupIncomplete } from "../lib/site";
import { writePitch } from "../lib/pitch";
import { sendPitch, sendReport, type Draft } from "../lib/mail";
import { isBlocked, sleep } from "../lib/util";
import { alreadyEmailed, claim, release } from "../lib/dedupe";

const MIN_FIT = Number(process.env.MIN_FIT ?? 7);
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN ?? 15);

// Vercel kills the function at 300s with NO report and NO emails. These budgets keep every run inside that.
const PREPARE_BUDGET_MS = Number(process.env.PREPARE_BUDGET_MS ?? 140_000); // stop STARTING new launches after this
const PER_LAUNCH_MS = Number(process.env.PER_LAUNCH_MS ?? 75_000); // give up on a single launch after this
const SEND_DEADLINE_MS = Number(process.env.SEND_DEADLINE_MS ?? 270_000); // stop sending after this

type Prep = { draft?: Draft; skip?: string };

function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(fallback);
      },
    );
  });
}

async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

async function prepare(l: Launch): Promise<{ draft?: Draft; skip?: string }> {
  try {
    const site = await findSite(l);
    if (!site) return { skip: "no_site" };
    const contact = await findContact(site);
    if (!contact) return { skip: "no_email" };
    const email = contact.email.toLowerCase();
    if (isBlocked(email)) return { skip: "blocklisted" };
    if (await alreadyEmailed(email)) return { skip: "already_emailed" };
    const pitch = await writePitch(l, contact.text);
    if (pitch.fit_score < MIN_FIT) return { skip: "low_fit" };
    return { draft: { launch: l, to: email, source: `${contact.source} @ ${site}`, ...pitch } };
  } catch (e) {
    if (e instanceof LookupIncomplete) return { skip: "lookup_incomplete" };
    return { skip: `error: ${(e as Error).message}` };
  }
}

type Sent = { d: Draft; id: string };
type Failed = { d: Draft; error: string };

export async function GET(req: Request): Promise<Response> {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  // Optional ?date=YYYY-MM-DD to run a specific UTC day (handy for testing)
  const date = new URL(req.url).searchParams.get("date") ?? undefined;

  try {
    // Without Redis every launch that reaches the dedupe step throws, so nothing could ever be sent.
    // Fail immediately (and say so in the report) instead of spending a minute finding contacts first.
    if (!process.env.REDIS_URL && process.env.ALLOW_NO_REDIS !== "true") {
      throw new Error("REDIS_URL is not set. Add it in Vercel (e.g. Upstash Redis), or set ALLOW_NO_REDIS=true to run without cross-day dedupe.");
    }

    const runStart = Date.now();
    const window = dayWindow(date);
    const launches = await fetchLaunches(window, Number(process.env.LAUNCH_COUNT ?? 100));

    // Launches are sorted by votes and we only send MAX_PER_RUN, so once enough drafts are ready
    // there is no point preparing the rest. The +5 margin covers in-run duplicates and failed claims.
    let ready = 0;
    const results = await pool(
      launches,
      Number(process.env.PREPARE_CONCURRENCY ?? 8),
      (l): Promise<Prep> => {
        if (ready >= MAX_PER_RUN + 5) return Promise.resolve<Prep>({ skip: "enough_drafts" });
        if (Date.now() - runStart > PREPARE_BUDGET_MS) return Promise.resolve<Prep>({ skip: "time_budget" });
        return withDeadline<Prep>(prepare(l), PER_LAUNCH_MS, { skip: "launch_timeout" }).then((r) => {
          if (r.draft) ready++;
          return r;
        });
      },
    );

    const skips: Record<string, number> = {};
    const errors: string[] = [];
    const drafts: Draft[] = [];
    const seenEmails = new Set<string>(); // de-dupe within this run only
    for (const r of results) {
      if (r.draft) {
        if (seenEmails.has(r.draft.to)) skips.duplicate_in_run = (skips.duplicate_in_run ?? 0) + 1;
        else {
          seenEmails.add(r.draft.to);
          drafts.push(r.draft);
        }
      } else {
        const key = r.skip!.split(":")[0];
        skips[key] = (skips[key] ?? 0) + 1;
        if (key === "error") errors.push(r.skip!);
      }
    }

    drafts.sort((a, b) => b.fit_score - a.fit_score);
    const batch = drafts.slice(0, MAX_PER_RUN);

    // Send directly (no dry-run / draft stage)
    const sent: Sent[] = [];
    const failed: Failed[] = [];
    for (const d of batch) {
      if (Date.now() - runStart > SEND_DEADLINE_MS) {
        skips.send_time_budget = (skips.send_time_budget ?? 0) + 1;
        continue;
      }
      // Atomically reserve this company before sending; skip if someone (or an earlier run) already has it.
      if (!(await claim(d.to))) {
        skips.already_emailed = (skips.already_emailed ?? 0) + 1;
        continue;
      }
      try {
        const id = await sendPitch(d);
        console.log(JSON.stringify({ event: "sent", to: d.to, launch: d.launch.name, subject: d.subject, id })); // Vercel logs
        sent.push({ d, id });
        await sleep(2000); // gentle pacing
      } catch (e) {
        await release(d.to); // email never went out, so un-reserve the company
        failed.push({ d, error: (e as Error).message });
        errors.push(`send ${d.to}: ${(e as Error).message}`);
      }
    }

    const details = results.slice(0, 10).map((r, i) => ({
      name: launches[i].name,
      website: launches[i].website,
      result: r.draft ? `drafted:${r.draft.to}` : r.skip,
    }));
    const uniqueErrors = [...new Set(errors)].slice(0, 5);

    // Report to the owner after every run, even when nothing was sent
    const lines: string[] = [];
    lines.push(`Window: ${window.after} -> ${window.before}`);
    lines.push(`Launches checked: ${launches.length}`);
    lines.push(`Passed filters: ${drafts.length} (max per run: ${MAX_PER_RUN})`);
    lines.push(`Sent: ${sent.length}   Failed: ${failed.length}`);
    lines.push(`Skipped: ${JSON.stringify(skips)}`);
    lines.push(`Elapsed: ${Math.round((Date.now() - runStart) / 1000)}s of 300s`);
    const on = (k: string) => (process.env[k] ? "set" : "MISSING");
    lines.push(`Env: GROQ_API_KEY=${on("GROQ_API_KEY")}, REDIS_URL=${on("REDIS_URL")}, BRAVE_API_KEY=${on("BRAVE_API_KEY")}`);

    if (sent.length) {
      lines.push("", "=== SENT ===");
      sent.forEach(({ d, id }, i) => {
        lines.push(
          `#${i + 1} ${d.launch.name} (fit ${d.fit_score}/10)`,
          `To: ${d.to}  [found via ${d.source}]`,
          `PH: ${d.launch.url}`,
          `Subject: ${d.subject}`,
          `Resend id: ${id}`,
          `Why: ${d.reason}`,
          "",
          d.body,
          "",
          "----------",
        );
      });
    }
    if (failed.length) {
      lines.push("", "=== FAILED TO SEND ===");
      failed.forEach(({ d, error }) => lines.push(`${d.launch.name} -> ${d.to}: ${error}`));
    }
    if (uniqueErrors.length) {
      lines.push("", "=== ERRORS ===", ...uniqueErrors);
    }
    const siteNotes = takeSiteNotes();
    if (siteNotes.length) lines.push("", "=== SITE LOOKUP NOTES ===", ...siteNotes.slice(0, 40));
    const finderNotes = takeFinderNotes();
    if (finderNotes.length) lines.push("", "=== EMAIL FINDER NOTES ===", ...finderNotes.slice(0, 40));
    lines.push("", "=== DEBUG ===", JSON.stringify({ window, details }, null, 2));

    try {
      await sendReport(`[Outreach] ${sent.length} sent, ${failed.length} failed, ${launches.length} launches`, lines.join("\n"));
    } catch (e) {
      console.error("report email failed:", (e as Error).message);
      errors.push(`report: ${(e as Error).message}`);
    }

    return Response.json({
      window,
      launches: launches.length,
      drafted: drafts.length,
      sent: sent.length,
      failed: failed.length,
      skips,
      errors: [...new Set(errors)].slice(0, 5),
      details,
    });
  } catch (e) {
    // Whole run crashed (Product Hunt, missing env var, etc.): tell the owner and return 500
    const msg = (e as Error).message;
    console.error("cron failed:", msg);
    try {
      await sendReport("[Outreach] RUN FAILED", `The run crashed before finishing:\n\n${msg}`);
    } catch {
      /* nothing else we can do */
    }
    return Response.json({ error: msg }, { status: 500 });
  }
}
