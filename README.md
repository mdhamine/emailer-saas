# Product Hunt outreach agent (Vercel Cron + Resend) - stateless

Daily: fetch yesterday's PH launches -> scrape site for contact email -> Claude scores fit and drafts a pitch -> Resend sends (or emails you a dry-run digest). No database, no Redis, nothing sto
red.



## Deploy


1. `npm i`, `vercel link`
2. Add every variable from `.env.example` in Vercel > Settings > Environment Variables.
3. `vercel --prod`
4. Test (keep DRY_RUN=true):
   `curl -H "Authorization: Bearer $CRON_SECRET" https://YOUR-APP.vercel.app/api/cron`
5. Check the digest in your inbox. When pitches look good, set `DRY_RUN=false` and redeploy.

## How it stays stateless
- **No duplicate launches:** each run covers one full UTC day (yesterday 00:00Z to today 00:00Z). Daily runs never overlap.
- **Unsubscribes:** emails tell people to reply "unsubscribe" (replies go to REPLY_TO). Add their email or domain to the `BLOCKLIST` env var and redeploy. Do this promptly (CAN-SPAM requires honoring requests within 10 business days).
- **Bounces/complaints:** check the Resend dashboard and add offenders to `BLOCKLIST`.
- **Send history:** only in Vercel function logs and the Resend dashboard.

## Auto-reply to a yes
`/api/replies` runs every 2 hours. It reads the inbox in `IMAP_*` (read-only), finds replies to your pitches by subject, and sends the text in `lib/followup.ts` to people who answered yes. Every new reply is listed in an email to `OWNER_EMAIL`.
- While `FOLLOWUP_BODY` is empty or `DRY_RUN=true`, nothing is sent and the email shows what would have been.
- Each company gets the follow-up once. Messages you already answered yourself and automatic replies are skipped.
- Unclear replies are never answered automatically. They are in the report for you to answer.
- The schedule uses 12 daily crons because Vercel Hobby rejects crons that run more than once a day. On Pro you can replace them with one, such as `*/10 * * * *`.

## Caveats
- Don't trigger the endpoint manually in live mode for the same day twice: it will email the same people again.
- If the same founder launches again on a later day, they can be pitched again (nothing remembers). Use BLOCKLIST for people you've already contacted if that matters.
- If deploy rejects `maxDuration: 300`, lower it to 60 in vercel.json and set MAX_PER_RUN to ~8.
