# Deployment

How the CRM is hosted and how a change gets from a developer's machine to the team. Last updated 2026-12-19.

## Status

- 2026-12-19: the app runs on Railway. Production is https://crm.properlypr.com (Phase 1 complete, released the same evening; Google sign-in confirmed there); the Railway-generated URL https://crm-app-production-574b7b26.up.railway.app still answers but sign-in redirects to the custom domain. The database holds mock data from `npm run db:seed`; it will be wiped (`npm run db:wipe`) and replaced with the real CSV import before the team starts working in it.
- `crm.properlypr.com` went live on 2026-12-19: DNS records added at Bluehost, ownership verified by Railway, certificate issued (Let's Encrypt), production `AUTH_URL` set to `https://crm.properlypr.com`.
- The earlier Vercel test site (`properlypr-crm-gold.vercel.app`) is still up and will be retired once the team has moved to the Railway URL.

## Where it runs

Railway project **ProperlyPR CRM database** (workspace "ProperlyPR's Projects", region us-west2). Two services, each present in two environments:

| | production | staging |
| --- | --- | --- |
| Git branch | `master` | `staging` |
| App URL | https://crm.properlypr.com (also https://crm-app-production-574b7b26.up.railway.app) | https://crm-app-staging-5b952540.up.railway.app |
| Database | Postgres 18, own data | Postgres 18, own data, seeded with mock data |

- **crm-app**: the Next.js app, built from the GitHub repo `waleedarifsiddiqui/ProperlyPR-CRM-System` with Railpack. Every push to the environment's branch builds and deploys it. Before each deploy Railway runs `npx tsx src/db/migrate.ts` (the pre-deploy command), so the database schema is always migrated before new code serves traffic. Health check: `GET /api/health`, 120 s timeout; restart on failure up to 5 times.
- **Postgres**: Railway's `postgres-ssl` image. The app reaches it over Railway's private network through the `DATABASE_URL` reference variable. A public TCP proxy exists per environment for running migrations or the seed from a developer machine; credentials are only in the Railway dashboard, never in the repo.

## Environment variables (names only)

Set per environment on `crm-app`: `DATABASE_URL` (reference to the Postgres service), `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST=true`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INITIAL_ADMIN_EMAILS`, `NODE_ENV=production`.

JustCall (unit 2.1, see "JustCall webhook"): `JUSTCALL_WEBHOOK_SECRET` (the JustCall API Secret; without it the webhook answers 503) and `JUSTCALL_WEBHOOK_URL` (that environment's webhook URL, exactly as registered in JustCall). `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET` are optional and unused so far (unit 2.3 needs nothing from JustCall's API).

Optional: `LIVE_TRANSPORT=inprocess` turns off live updates across instances (see "Live updates across instances"); leave it unset.

`AUTH_URL` must be the public URL of that environment (production and staging differ). Without it, Auth.js builds its OAuth callback from the host Railway's proxy presents to the container (`localhost:8080`) and Google sign-in bounces to a dead address. When the custom domain goes live, change production's `AUTH_URL` to `https://crm.properlypr.com`.

Values are copied from the developer's `.env` with the Railway CLI (`railway variables --set NAME=value`), never pasted into files in the repo. `.env*` is git-ignored.

## Google OAuth

The OAuth client must list one redirect URI per environment: `https://<app url>/api/auth/callback/google` for the production URL, the staging URL and `crm.properlypr.com`. Only `@properlypr.com` accounts can sign in; a new account waits as "pending" until an admin approves it.

## Release flow

1. Every unit of work is committed on `staging` and pushed. Railway deploys it to the staging URL within about two minutes. The team checks it there against staging data.
2. A release is `staging` merged into `master` and pushed. Railway deploys production the same way, running migrations first.
3. If a production deploy goes wrong, Railway can roll back to the previous deployment from the dashboard (database migrations are not rolled back automatically; write them so the old code still works).

## Custom domain

`crm.properlypr.com` is attached to the production `crm-app` service. For it to resolve, two records go into the properlypr.com zone at Bluehost:

- CNAME `crm` → `5jt61am1.up.railway.app`
- TXT `_railway-verify.crm` → `railway-verify=3742e90b7d498066582849ae845a1546f89e509b6a6bd0c419a8dea33a147c71`

Railway issues the TLS certificate once the records are visible. Then set production `AUTH_URL` to `https://crm.properlypr.com` and redeploy.

## Running migrations or the seed against a hosted database

From the repo, with the Railway CLI logged in and linked to the project, typed in cmd.exe:

```
railway run --environment staging --service Postgres -- powershell -NoProfile -Command "$env:DATABASE_URL=$env:DATABASE_PUBLIC_URL; npm run db:migrate; npm run db:seed"
```

Not in Git Bash: inside double quotes it replaces `$env` with an empty value, so `DATABASE_URL` is never set. From PowerShell, put the text after `-Command` in single quotes instead (an outer PowerShell would otherwise replace `$env:…` before the inner one runs).

The seed refuses to run with `NODE_ENV=production` and is for staging only. Production is migrated by the pre-deploy command; it is never seeded with mock data once real data is in.

### Clearing the mock data before the real CSV (`db:wipe`)

Production holds mock data from the seed until the team starts with the real spreadsheet. To switch over, an admin clears the records and then imports the CSV in the app. `npm run db:wipe` deletes every organization (Trash included), lead, timeline entry, import batch and review item, in one transaction, and keeps the users as they are (accounts, roles, approvals, permissions and the user-management history), so nobody needs approving again. It is a command-line script only; nothing in the app runs it.

1. Make sure nobody is working in the CRM (open screens keep showing the old rows until they reload).

   The commands below use the same form as the migrate and seed command above. Type them in cmd.exe, or in PowerShell with the text after `-Command` in single quotes instead of double quotes (an outer PowerShell would replace `$env:…` in double quotes before the inner one runs). Not in Git Bash, which replaces `$env` inside double quotes with an empty value, so `DATABASE_URL` would never be set. These exact commands haven't been run against Railway yet. Whatever the shell, read the first line the script prints (the database) before using the flag.
2. Look first. Without the flag it deletes nothing; it prints the database and how many rows per table it would delete, and exits with code 1:

   ```
   railway run --environment production --service Postgres -- powershell -NoProfile -Command "$env:DATABASE_URL=$env:DATABASE_PUBLIC_URL; npm run db:wipe"
   ```

   Check that the first line names the database you mean (`Postgres (<host>:<port>/railway)`), and that the counts look like mock data (the seed's 62 organizations, or a few more if people added some while testing).
3. Wipe, with the flag exactly as written and nothing else after npm's `--`:

   ```
   railway run --environment production --service Postgres -- powershell -NoProfile -Command "$env:DATABASE_URL=$env:DATABASE_PUBLIC_URL; npm run db:wipe -- --yes-delete-all-records"
   ```

   It prints the counts again, then `Deleted … Kept N users.` Writes from the running app wait until it has finished. If anything fails, nothing is deleted.
4. Sign in to the production URL as an admin and import the real file at **Organizations > Import CSV**. Every imported lead starts as New.

There is no undo, and the seed must not be run again on production afterwards. The same commands with `--environment staging` clear staging; `npm run db:seed` refills it with mock data.

## Live updates across instances

Since unit 1.10, every `crm-app` instance listens on Postgres (`LISTEN properlypr_live`) for changes made through the other instances, so open screens update without a reload whichever instance a browser is connected to: with more than one replica, and while old and new instances overlap during a deploy. Both sides must run 1.10 or later: during the deploy that first brings 1.10, the old instance doesn't send notifications, so changes made through it don't reach screens on the new one until it is gone. Nothing to configure: it turns itself on when `DATABASE_URL` is set. How it works is in `docs/architecture.md`, Live updates, "Across server instances".

- **Connections.** Each instance holds one extra Postgres connection for this (`application_name` `properlypr-crm-live`), besides its pool. It is closed on SIGTERM, so a deploy doesn't leave it behind. While old and new instances both run, each gets the other's changes; once the old one has had SIGTERM, browsers still connected to it stop getting changes made through the new one until it exits and they reconnect.
- **Logs.** At start-up an instance logs `Live updates: listening on Postgres channel properlypr_live (instance …)`. If Postgres restarts, it logs `Live updates: lost the Postgres listening connection …` once, keeps retrying (up to every 30 s), and logs `Live updates: listening again …` once it is back. While it is reconnecting, that instance's screens still get changes made through it, but not those made through other instances.
- **Turning it off.** `LIVE_TRANSPORT=inprocess` on `crm-app` makes each instance deliver only its own changes (as before 1.10). Only for debugging with a single instance.
- **Migration.** 1.10 adds `drizzle/0006_live_transport.sql`: one column, `import_batches.reassigned jsonb NOT NULL DEFAULT '[]'`, applied by the pre-deploy command. Adding a column with a constant default doesn't rewrite the table, and the previous release ignores the column, so a rollback of the app needs nothing.

### Checking it against a hosted database (`live:smoke`)

`npm run live:smoke` opens two independent Postgres connections in one process, as two instances would, on a private channel of its own (running app instances never see its events), warms both sides up (untimed: a `select 1` through each pool and one event each way, so the budget measures delivery rather than opening connections over a slow link; it prints how long that took), then publishes through one and requires the other to receive each event within 2 seconds (`LIVE_SMOKE_WITHIN_MS` changes the budget; the first line shows it), rebuilt from the database and delivered once on each side: a user-management event both ways, a lead change (for the latest timeline entry) and an import (the latest batch) when there are any. It only reads; it writes nothing. A check that misses the budget says whether the event arrived late (and after how long) or never. Exit code 0 when every check passed, 1 otherwise. Run it after the deploy that applies migration `0006` (the import check reads the new column).

Against staging, from the repo with the Railway CLI logged in and linked, typed in cmd.exe. Not in Git Bash: inside double quotes it replaces `$env` with an empty value, so `DATABASE_URL` is never set. Not in PowerShell either, which replaces `$env:…` before the inner PowerShell runs; from PowerShell, put the text after `-Command` in single quotes instead.

```
railway run --environment staging --service Postgres -- powershell -NoProfile -Command "$env:DATABASE_URL=$env:DATABASE_PUBLIC_URL; npm run live:smoke"
```

It prints the database first (`Postgres (<host>:<port>/railway)`), then one `PASS` or `FAIL` line per check and `All N checks passed.`

## JustCall webhook

Since unit 2.1, JustCall tells the CRM about calls: when a rep sets a disposition in JustCall, the lead with that phone number moves to the matching status on every open screen. How it works is in `docs/architecture.md`, "JustCall".

**1. Set the variables on `crm-app`** (per environment, with the Railway CLI or the dashboard; values never in the repo):

| Variable | staging | production |
| --- | --- | --- |
| `JUSTCALL_WEBHOOK_SECRET` | the JustCall API Secret | the same API Secret |
| `JUSTCALL_WEBHOOK_URL` | `https://crm-app-staging-5b952540.up.railway.app/api/justcall/webhook` | `https://crm.properlypr.com/api/justcall/webhook` |

The secret is the **API Secret** of the team's JustCall API key: in JustCall, profile icon (top right) → **APIs and Webhooks** → the API key and secret (an admin of the JustCall account can see or create it). JustCall signs every webhook delivery with that secret; it is not a separate "webhook secret". Without `JUSTCALL_WEBHOOK_SECRET` the webhook answers 503 to everything (logged once per instance). `JUSTCALL_WEBHOOK_URL` must be exactly the URL saved in JustCall (same scheme, host and path, no trailing slash), because JustCall signs it; if it is unset, the URL in each delivery is used.

Set the variables and let the deploy finish **before** saving the URL in JustCall: JustCall checks the URL when it is saved, and the app must answer.

**2. Register the webhook in JustCall** (needs the Team plan or above; Sales Dialer events need Pro or above): profile icon → **APIs and Webhooks** → **Webhook Settings**. Add the environment's URL from the table to these events:

- **Call completed in JustCall** (`call.completed`): stores the call and matches its number to a lead.
- **Call updated in JustCall** (`call.updated`): carries the disposition and notes the rep sets after the call. This is the one that changes the status.
- If the team uses Sales Dialer: **Call completed in Sales Dialer** (`sd.call_completed`) and **Call updated in Sales Dialer** (`sd.call_updated`).
- Since unit 2.3: **Call AI report generated in JustCall** (`jc.call_ai_generated`): JustCall's AI notes, sentiment and transcript for a call, shown on **Calls** and on the lead's Calls panel. JustCall sends it only for calls its AI has written up (an AI feature of the JustCall plan); without it calls still show, with no AI notes.
- If the team uses Sales Dialer: **Call AI report generated in Sales Dialer** (`sd.call_ai_generated`) too.

Subscribe an AI-report event only together with its call-completed event. An AI report has no number or rep the CRM uses, so a call that only ever gets its AI report stays "Waiting for JustCall's call details". Only admins see such a call, on Calls, and it gets no Review item.

Use one URL per environment; staging and production are separate JustCall registrations, so a call reaches only the environments registered for it. Any other event sent to the URL is answered 200 and ignored.

**Dispositions (unit 2.3b).** The team's dispositions live in JustCall → Settings → **Call Dispositions**, list **"ProperlyPR Sales"**; JustCall sends them with the list name ("ProperlyPR Sales: No Answer"), which the CRM drops before matching. What each one does is decided in `docs/decisions.md` ("JustCall") and coded in `src/lib/justcall-dispositions.ts`: No Answer, Voicemail Left, Callback Requested, Connected - Follow-Up, Interested / Qualified, Appointment Booked, Not Interested, Wrong / Bad Number (also a "wrong number" Review item), DNC Request (sets do not call), Disqualified, Email Requested; "Pipedrive: Call" is noted on the timeline without a status change. Capitals, spaces and punctuation don't matter, but **renaming a code in JustCall, or adding one, needs a matching change in `src/lib/justcall-dispositions.ts`** (and a deploy); until then the new name changes no status and the timeline says "is not mapped to a status". A few plain wordings from unit 2.1 ("Interested", "Meeting booked", "Do not call", "Voicemail", "Wrong number", …) are kept as aliases; the file lists them.

**Missed calls (unit 2.3b).** An incoming call nobody answered (JustCall's call type missed, voicemail, unanswered, abandoned, busy, failed, blocked or restricted, or any incoming call with a missed-call reason such as "Call arrived after your working hours") that matches no lead, or several, gets **no Review item**: it is listed on **Calls** under the **Missed** filter, with why ("After hours"), for someone to call back. One whose number is a lead's goes on that lead's timeline ("Missed call from …"). Outgoing calls nobody picked up still go to Review when they match no lead. Calls stored before this release (including the three unanswered Main Line calls on staging, which already have Review items from 2.1) are not changed: no backfill.

**3. Check it.** Make a test call to a number that is on a lead, set a disposition (e.g. "ProperlyPR Sales: Interested / Qualified"), and watch the lead's status change on an open Organizations table. An answered call or an outgoing call to a number on no lead shows up in **Review** under "Calls that matched no lead"; a missed incoming one shows up on **Calls** under **Missed**. JustCall's **Monitoring Logs** (APIs and Webhooks → Monitoring Logs → v2 webhooks) show each delivery and the CRM's answer; the app logs every refused delivery with the reason (`JustCall webhook: refused …`).

**What the answers mean.** 200: done, or a repeat of a delivery already handled (nothing done twice), or JustCall's URL validation. 401: signature missing or wrong, or its timestamp more than 5 minutes from the server's clock (check the secret and `JUSTCALL_WEBHOOK_URL`; the log line says which). 503: `JUSTCALL_WEBHOOK_SECRET` not set. 500: processing failed and nothing was saved; JustCall retries 500/502/503/504 up to 5 times, 30–90 s apart, and the retry is processed normally. JustCall warns by email and then blacklists a URL that fails too often, so fix 401s promptly.

**Migration.** 2.1 adds `drizzle/0007_calls.sql`: two new tables, `calls` and `justcall_webhook_events`, and nothing else. The previous release ignores them, so a rollback of the app needs nothing. 2.3 adds `drizzle/0009_call_reports.sql`: six nullable columns on `calls` (`ai_summary`, `ai_transcript`, `ai_sentiment`, `ai_score`, `ai_insights`, `ai_report_at`) with no default, so no table rewrite; the previous release ignores them. AI reports that arrive before that deploy are answered 200 and logged as ignored by the old release, and JustCall doesn't send them again. 2.3b adds `drizzle/0011_missed_calls.sql`: three columns on `calls` (`call_type` and `missed_reason`, nullable text; `missed`, boolean, not null, default false; a constant default, so no table rewrite on Postgres 11+) and a partial index on `started_at` where `missed`; the previous release ignores them. The `wrong_number` Review reason was already in the enum (since `0001`), so no enum change.

**API key (`JUSTCALL_API_KEY`, `JUSTCALL_API_SECRET`).** Optional, and not used by anything yet: calls, recording links and AI reports all arrive through the webhook, so nothing in Calls or the lead's Calls panel is missing without them. (The webhook's own secret, `JUSTCALL_WEBHOOK_SECRET`, is the same API Secret and is required.) A later unit that calls JustCall's API, such as exporting leads to JustCall, will need them.

**Body size.** AI reports carry the whole transcript, so the webhook accepts bodies up to 4 MB (call events are a few KB).

## Known limits

- Live updates sent by other instances while an instance is reconnecting to Postgres are missed by that instance's open screens; they catch up on their next change or refresh.
- JustCall's signature covers the secret, the URL, the event type and the timestamp, not the body. A delivery is accepted only with the right secret and within 5 minutes of its timestamp, and each `request_id` is processed once, but someone who captured a signed delivery's headers could reuse them with another body of the same type within those 5 minutes. Deliveries travel over HTTPS, so that needs the headers to leak first.
- The timestamp JustCall signs (`2024-03-21 17:08:22` in its docs) has no time zone; it is read as UTC. If real deliveries are all refused as stale, the log line shows by how many seconds, which reveals the zone; verify on staging with the first real delivery.
- JustCall's docs don't say whether a retried delivery gets a new timestamp. If it keeps the first one, retries later than 5 minutes after the first attempt (JustCall retries up to 5 times, 30–90 s apart) are refused as stale. Worth checking with one retry on staging (e.g. briefly unset `JUSTCALL_WEBHOOK_SECRET` so the first attempt gets 503).
- `justcall_webhook_events` keeps one row per delivery and nothing deletes them yet; a clean-up of old rows can come later.
- The **Recording** link on Calls is JustCall's own recording URL from the call event, opened in a new tab. Whether it plays for anyone with the link or asks for a JustCall login, and how long it stays valid, isn't documented; check one on staging. The CRM never downloads or stores recordings.
- AI-report transcripts are kept on the call with no clean-up yet (about 100 KB for an hour's call).
