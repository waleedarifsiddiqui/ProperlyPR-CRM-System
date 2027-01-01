# Deployment

How the CRM is hosted and how a change gets from a developer's machine to the team. Last updated 2026-12-19.

## Status

- 2026-12-19: the app runs on Railway. Production is https://crm.properlypr.com (Phase 1 complete, released the same evening; Google sign-in confirmed there); the Railway-generated URL https://crm-app-production-574b7b26.up.railway.app still answers but sign-in redirects to the custom domain. The database holds mock data from `npm run db:seed`; it will be wiped (`npm run db:wipe`) and replaced with the real CSV import before the team starts working in it.
- `crm.properlypr.com` went live on 2026-12-19: DNS records added at Bluehost, ownership verified by Railway, certificate issued (Let's Encrypt), production `AUTH_URL` set to `https://crm.properlypr.com`.
- The earlier Vercel test site (`properlypr-crm-gold.vercel.app`) is still up and will be retired once the team has moved to the Railway URL.

## Where it runs

**No staging site since 2026-12-23** (user decision, `docs/decisions.md`, "Hosting"): the staging environment was removed from Railway to save money. Only production exists. Every "check it on staging" step below is done on localhost instead (`npm run dev`, test routes on, seed data), and the staging column, URL, variables and webhook registrations in this file are history.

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

JustCall (unit 2.1, see "JustCall webhook"): `JUSTCALL_WEBHOOK_SECRET` (the JustCall API Secret; without it the webhook answers 503) and `JUSTCALL_WEBHOOK_URL` (that environment's webhook URL, exactly as registered in JustCall). Export to JustCall (unit 2.4, see "Export to JustCall"): `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET` (the team's JustCall API key and its secret; without them the export says "JustCall export is not set up on this server" and sends nothing). Set on staging already; production gets them at release. `JUSTCALL_API_BASE_URL` is for the end-to-end tests only and is ignored by a production build; never set it on Railway.

Instantly (unit 2.7, see "Instantly webhook"): `INSTANTLY_API_KEY` (an Instantly API v2 key with the scopes `webhooks:all`, `leads:all`, from unit 2.8 `campaigns:read` and from unit 2.9 `emails:read` and `emails:create`, or `all:all`; without it Settings → Instantly says it isn't set up). The key on staging was checked on 2026-12-20 with a read-only `GET /api/v2/campaigns`: it returns 200, so `campaigns:read` is included (the key was created with campaigns:read, leads:all, emails:read, emails:create, webhooks:all, webhook_events:read, accounts:read, account_campaign_mappings:read and lead-labels:read). Production needs the same variable set by hand; until then Settings → Instantly says it isn't set up. `INSTANTLY_API_BASE_URL` is for the end-to-end tests only and is ignored by a production build; never set it on Railway. `AUTH_URL` must be set: it is where Instantly is told to post.

Claude API (unit 3.7b, see "AI email draft from the call (unit 3.7b)"): `ANTHROPIC_API_KEY` (an Anthropic API key; set by the user on Railway, per environment; without it no draft is made and Email requested's first email starts from its template, saying AI drafting isn't set up). `ANTHROPIC_API_BASE_URL` is for the end-to-end tests only and is ignored by a production build; never set it on Railway. `ANTHROPIC_BASE_URL` is ignored: the CRM always talks to `https://api.anthropic.com`. Which model each feature uses (unit 3.37, see "AI models per feature (unit 3.37)"): `AI_MODEL_CALL_SCORING` (default `claude-haiku-5-5`) and `AI_MODEL_DRAFTS` (default `claude-opus-5-5`), both optional; leave them unset to use the defaults. Both features share the one `ANTHROPIC_API_KEY`.

Files on leads (unit 3.6, see "Files on leads (unit 3.6)"): `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and, if the provider needs one, `S3_REGION` (default `auto`). Without all four the CRM keeps files on the container's disk under `.data/files/`, which a redeploy wipes, and Settings says "Files are stored on this machine under .data/files (development only)".

Optional: `LIVE_TRANSPORT=inprocess` turns off live updates across instances (see "Live updates across instances"); leave it unset.

`AUTH_URL` must be the public URL of that environment (production and staging differ). Without it, Auth.js builds its OAuth callback from the host Railway's proxy presents to the container (`localhost:8080`) and Google sign-in bounces to a dead address. When the custom domain goes live, change production's `AUTH_URL` to `https://crm.properlypr.com`.

Values are copied from the developer's `.env` with the Railway CLI (`railway variables --set NAME=value`), never pasted into files in the repo. `.env*` is git-ignored.

## Google OAuth

The OAuth client must list one redirect URI per environment: `https://<app url>/api/auth/callback/google` for the production URL, the staging URL and `crm.properlypr.com`. Only `@properlypr.com` accounts can sign in; a new account waits as "pending" until an admin approves it.

### Gmail send permission (unit 2.10)

Email from the CRM (docs/architecture.md, "Email from the CRM (unit 2.10)") uses the same OAuth client and the same redirect URIs as sign-in: the Gmail permission trip comes back to `/api/auth/callback/google`, so no redirect URI has to be added. Prerequisites in Google Cloud, on the project that owns the OAuth client:

1. The **Gmail API** is enabled (APIs & Services → Library → Gmail API → Enable).
2. The OAuth consent screen is **Internal** (only properlypr.com accounts) and lists the scope `https://www.googleapis.com/auth/gmail.send` under Data access. No other Gmail scope is used.
3. In the Workspace admin console, the third-party app access policy doesn't block the CRM's OAuth client from Gmail (Security → Access and data control → API controls). If it does, reps see Google's "access blocked" page on the permission screen.

No new environment variable. The stored Google tokens are encrypted with a key derived from `AUTH_SECRET` (HKDF-SHA256, AES-256-GCM), so changing `AUTH_SECRET` makes the stored Gmail permission unreadable: since unit 2.15 the next send forgets it and nobody can send until hunza.k@properlypr.com connects again (see "Shared sender" below), and nothing else breaks. `AUTH_URL` must be set (it already must be for sign-in): the permission trip builds its return address from it.

`GOOGLE_API_BASE_URL` is for the automated tests only (it points the CRM at the fake Google under `/api/test/google`) and is ignored unless test routes are enabled. Never set it on Railway.

Checking it on staging (use a lead whose working email is a mailbox you can read). **Superseded by unit 2.15:** reps no longer connect their own Gmail; use the "Shared sender (unit 2.15)" steps below instead. The 2.10 steps are kept for the record:

1. Open the lead's record and press **Email**. The compose panel opens with From your properlypr.com address ("Gmail not connected") and To the lead's working email. Write a subject and message and press **Connect Google**.
2. Google shows its permission screen once, for your signed-in account, asking to "Send email on your behalf". Allow it. You come back to the same page, the panel reopens with what you wrote and says Gmail is connected. If Google's screen hangs after Continue, close that tab and press Connect Google again (seen once on production on 2026-12-20; the retry connected in 6 s). An ad-blocker blocking Google's own `play.google.com/log` beacon on that screen is harmless. Verified on production by the user on 2026-12-21: the permission screen, a real send from the rep's mailbox and the copy in Sent all worked.
3. Press **Send**. "Email sent to <address> from your Gmail." shows, the timeline gets "Email sent by <you>: “<subject>”" without a refresh (check in a second window too), and the email arrives in the lead's mailbox from your address. A copy is in your Gmail **Sent** folder.
4. Send a second email: no Google screen this time.
5. On the permission screen in step 2, choosing another Google account (a personal Gmail, or a colleague's) is refused with "That wasn't the Google account you signed in to the CRM with…", nothing is stored, and the CRM gives back Google's grant for that account (unless that account has connected its own Gmail to the CRM). Try it once.
6. Settings → Users (admin) shows "Gmail connected <date>" for you. Settings → Sending email → Disconnect Gmail: the CRM no longer appears at myaccount.google.com/permissions, and the next send asks for permission again.
7. Remove the CRM's access at myaccount.google.com/permissions without disconnecting in the CRM, then send: the panel says Google no longer lets the CRM send and offers "Connect Google again"; nothing is added to the timeline.
8. Mark a test lead do not email: its record has no Email button. If the compose panel was already open on it, Send is refused with the do-not-email message.

### Shared sender (unit 2.15)

Every email the CRM sends (record, slide-over, the dock's Email pill) now goes from **`ProperlyPR <hunza.k@properlypr.com>`**, whoever writes it; the timeline and "My calls and emails" still say which rep sent it, the copy is in hunza.k's **Sent** folder and replies arrive in hunza.k's inbox. Instantly campaigns and Instantly replies are unchanged. How it works: `docs/architecture.md`, "Shared sender (unit 2.15)".

**1. Nothing to configure.** No new environment variable and nothing new in Google Cloud: the same OAuth client, redirect URI, Gmail API and `gmail.send` scope as 2.10 (prerequisites above). The address is fixed in code (`src/lib/shared-sender.ts`).

**2. Migration.** `drizzle/0025_shared_sender.sql` creates `shared_mailbox` (at most one row, for hunza.k@properlypr.com only, enforced by a check constraint and a unique index) and **drops `gmail_connections`**, so every rep's stored Gmail permission is deleted. Safe in Railway's pre-deploy step. Until hunza.k connects (step 3), **nobody can send email from the CRM**: the compose panel says "hunza.k@properlypr.com is not connected", and admins see the same on Settings. Rolling the app back after this migration would need the old table back; don't.

**3. Once on production, right after the release: hunza.k connects the mailbox.**

1. Sign in to the CRM as **hunza.k@properlypr.com** (already an approved admin).
2. Open **Settings**. The "Sending email" card says hunza.k@properlypr.com is not connected. Press **Connect hunza.k@properlypr.com**.
3. On Google's screen choose the **hunza.k@properlypr.com** account (any other account is refused and nothing is stored) and allow "Send email on your behalf".
4. Back on Settings: "hunza.k@properlypr.com is connected…", and the card shows Connected and a Disconnect button. Only hunza.k sees Connect and Disconnect; other admins see the state and "Only hunza.k@properlypr.com can connect it"; reps see nothing about Gmail on Settings.

**4. The reps' old Google permissions.** The migration deletes what the CRM stored, but it can't withdraw the permission each rep gave Google in 2.10 (that needs each token sent to Google, which a migration doesn't do). Those grants are harmless now (the CRM has no token for them), and Google still lists the CRM for those reps. Tell reps they can remove it, if they wish, at **myaccount.google.com/permissions**; the Settings card says the same.

**5. Check it on localhost, then on production** (a lead whose working email is a mailbox you can read):

1. As a rep, open the lead and press **Email**: From reads "ProperlyPR <hunza.k@properlypr.com>" with "Shared mailbox"; there is no Google step. Send it: "Email sent to <address> from hunza.k@properlypr.com.", the timeline says "Email sent by <rep>" and "From hunza.k@properlypr.com to …". The email arrives from ProperlyPR <hunza.k@properlypr.com>; a copy is in hunza.k's Sent folder; replying to it reaches hunza.k's inbox.
2. From the dock's **Email** pill, send to an address no lead has: it arrives from the same mailbox and the rep's **My calls and emails** lists it under their name.
3. A rep's Settings has no Connect button and no Gmail card. Settings → Users (admin) shows one line: "Every email from the CRM goes out from ProperlyPR <hunza.k@properlypr.com>: connected …".
4. Optional, outside working hours (it stops everyone sending until reconnected): with a rep's compose panel open, hunza.k presses **Disconnect** on Settings. The rep's panel says "hunza.k@properlypr.com is not connected" and Send goes, without a reload. hunza.k connects again (step 3).

### Replies into the CRM (unit 5.4)

Email that reaches **hunza.k@properlypr.com** is read into the CRM about once a minute: a reply goes on its lead's timeline with its text and the lead's rep gets "<name> replied" in the bell; an email that matches no single lead goes on Review for admins (Attach to a lead, or Dismiss); **Reply** under the email answers it from hunza.k@properlypr.com in the same Gmail thread. The CRM only reads: it never deletes, moves, labels, archives or marks anything read in Gmail. How it works: `docs/architecture.md`, "Replies into the CRM (unit 5.4)" and "Scheduled jobs (unit 5.4)".

**1. Nothing to configure.** No new environment variable, no Railway cron service, nothing new on Railway: the inbox is read by a timer inside the app (decisions.md "Scheduled jobs"). In Google Cloud, the same OAuth client and the Gmail API already enabled for sending; the app now also asks for the **`gmail.readonly`** scope. If the OAuth consent screen lists its scopes (Google Cloud → Google Auth Platform → Data access), add `https://www.googleapis.com/auth/gmail.readonly` next to `gmail.send`; for an **Internal** app (properlypr.com Workspace only) no Google verification is needed. Don't set `DISABLE_SCHEDULED_JOBS` on `crm-app` (it turns the timer off; it exists for the tests).

**2. Migration.** `drizzle/0027_email_replies.sql`: four new enum values (`history_kind` `email_received`, `history_source` `mailbox`, `review_reason` `email_unmatched` and `email_set_aside`; `ALTER TYPE … ADD VALUE`, not used in the same migration), four new tables (`received_emails`, `mailbox_sync`, `mailbox_failures`, `scheduled_jobs`, with foreign keys to `leads` `ON DELETE CASCADE` and to `users`, `review_items`, `lead_status_history` `ON DELETE SET NULL`), an index on `received_emails.history_id`, two new indexes on existing tables (`lead_emails.gmail_message_id`, `outreach_log.gmail_message_id`; plain `CREATE INDEX`, which briefly blocks writes to those two tables while it builds: they are small), and the check constraint on `notifications.kind` dropped and re-added to allow `email_reply`. Existing rows all pass, nothing is rewritten: safe in Railway's pre-deploy step. The previous release ignores the new tables; a rolled-back app would show the new timeline kind as a plain line.

**3. Once on production, right after the release: hunza.k connects again (one time).** The connection made in 2.15 only allows sending. Until hunza.k reconnects, **sending keeps working** and Settings says "Reading replies needs hunza.k@properlypr.com to connect again"; nothing is read.

1. Sign in to the CRM as **hunza.k@properlypr.com**, open **Settings**. The "Sending email" card says reading needs a reconnect; press **Connect hunza.k@properlypr.com again**.
2. On Google's screen choose **hunza.k@properlypr.com** and leave both boxes ticked: "Send email on your behalf" and "View your email messages and settings".
3. Back on Settings: "hunza.k@properlypr.com is connected. Every email from the CRM goes out from it, and replies to it show on the leads." Within a minute the card says "Inbox last checked <date, time> PKT." The first check reads the last two days of the inbox, so recent replies to CRM emails appear on their leads straight away.
4. If the card says Google didn't give the CRM permission to read, connect again and leave "View your email messages and settings" ticked.

**4. Check it on production** (a test lead whose working email is a mailbox you can read):

1. As a rep, email the test lead from the CRM. From that mailbox, reply to it. Within a minute, without a reload, the lead's timeline shows "Reply from <name> <address>: '<subject>'" with your text (not the quoted email), and the rep's bell shows "<name> replied".
2. Press **Reply** under it: the compose panel has To filled in and "Re: <subject>". Send it: in the test mailbox it arrives in the same conversation, and in hunza.k's Gmail it is in the same thread.
3. From an address no lead has, send an email to hunza.k@properlypr.com: as an admin it is on **Review** under "Emails that matched no lead". Attach it to the test lead: it is on the lead's timeline ("Attached from Review by <you>"); a reply in the same thread later goes there by itself. Send another and **Dismiss** it: it leaves Review and its text is deleted from the CRM (it stays in Gmail).
4. A newsletter or automatic notification to hunza.k@properlypr.com doesn't appear anywhere in the CRM.
5. Settings → **Scheduled jobs** (admins): "Read replies from hunza.k@properlypr.com" with its last run; **Run now** runs it at once and says what it did.

**Gmail API quota.** Each check is one `history.list` call (5 quota units) plus, for each new message, one metadata read and, for kept mail, one full read (5 units each); about 7,200 units an hour when the inbox is quiet, far below Gmail's per-user limit (15,000 units per user per minute) and the project's daily allowance. The first check after a reconnect or a long outage reads up to 200 messages of the last two days. A quota error shows on Settings as the last error and the next minute tries again.

**What the messages mean.** "Reading replies needs hunza.k@properlypr.com to connect again": the connection has no read permission (made before 5.4, or the box was unticked) or Google stopped allowing it (permission removed or narrowed); sending is unaffected while Google allows it; hunza.k reconnects (step 3). "The last check failed: …" on Settings: Gmail's own answer (a Gmail outage or limit); the CRM tries again every minute and picks up where it stopped, so nothing is missed. "One email in hunza.k@properlypr.com couldn't be stored (try N of 3)": one message failed for a reason other than Gmail being unreachable or busy; the CRM tries it again each minute, and on the third failed try it **sets it aside** and reads on: an admin sees it on **Review** under "Emails the CRM couldn't store" with its sender, subject, date (when they could be read), Gmail id and the error. It is not on any lead and the CRM won't try it again: find it in Gmail, deal with it by hand, then mark the item resolved (and tell the developer, since it means a bug). If Google refuses the whole permission while reading (revoked, or expired), the CRM forgets it at once, as a failed send would: Settings shows hunza.k@properlypr.com as not connected and hunza.k connects again (step 3).

## Release flow

1. Every unit of work is committed on `staging` and pushed. Nothing deploys from that branch since 2026-12-23; the team checks it on localhost.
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

## Scheduled jobs (in-app timer)

Since unit 5.4 the background work runs on a timer inside each `crm-app` process (decisions.md "Scheduled jobs"), not on a Railway cron service; a job's claim on its `scheduled_jobs` row keeps two instances from running it at once. Nothing to configure; don't set `DISABLE_SCHEDULED_JOBS` on `crm-app` (it turns the timer off; it exists for the tests). Admins see each job's last run and can press **Run now** on Settings → **Scheduled jobs**. The list is `SCHEDULED_JOBS` in `src/server/job-list.ts` (details: `docs/architecture.md`, "Scheduled jobs (unit 5.4)"); the sections below say which unit added each one.

| Job | On Settings | When | Unit |
| --- | --- | --- | --- |
| `mailbox.poll` | Read replies from hunza.k@properlypr.com | About once a minute (50 s) | 5.4 |
| `ai_draft.make` | Draft follow-up emails from call transcripts | About every 30 s | 3.7b, 3.7b-2, 3.13 |
| `call_score.make` | Score calls for coaching from their transcripts | About every 30 s | 4.6 |
| `notifications.lead_overdue` | Tell reps about leads past their due date | US Eastern midnight | 3.2b |
| `notifications.step_due` | Tell reps when a follow-up step is due | About every 30 s | 3.2b |
| `notifications.overdue_digest` | Send admins the daily digest of overdue follow-ups | Checks every minute; sends once a day at the Daily digest time | 3.2b |
| `meetings.sync` | Read meeting changes from Google Calendar | About every 2 minutes | 5.6, 3.19a |
| `notifications.cleanup` | Delete read notifications after 30 days | US Eastern midnight | 3.2b |
| `files.purge` | Delete removed files after 30 days | US Eastern midnight | 3.6 |
| `exports.build` | Build full exports | Every 15 s (and at once when an export is started) | 6.4, 6.5 |
| `exports.purge` | Delete full exports after 7 days | US Eastern midnight | 6.4 |
| `webhooks.deliver` | Send webhook deliveries | About every 10 s | 6.2 |
| `api.purge` | Delete API logs after 30 days | US Eastern midnight | 6.2 |
| `sheets.live_report` | Refresh the live reporting Sheet | Every 15 minutes (nothing until social@properlypr.com connects it) | 6.5 |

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

**API key (`JUSTCALL_API_KEY`, `JUSTCALL_API_SECRET`).** Used only by Export to JustCall (unit 2.4, below): calls, recording links and AI reports all arrive through the webhook, so nothing in Calls or the lead's Calls panel needs them. (The webhook's own secret, `JUSTCALL_WEBHOOK_SECRET`, is the same API Secret and is required.)

**Body size.** AI reports carry the whole transcript, so the webhook accepts bodies up to 4 MB (call events are a few KB).

## Export to JustCall

Since unit 2.4, people can send leads to JustCall as contacts (bulk bar on Organizations and Interested; the JustCall row on the record and the slide-over). Do-not-call leads, and leads paused by an open "Phone matches a do-not-call lead" Review item, are never sent; the server refuses them. What is sent and how it works: `docs/architecture.md`, "Export to JustCall".

**1. Variables on `crm-app`** (per environment; values from the developer's `.env` with `railway variables --set`, never in the repo): `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET`, the team's JustCall API key and its secret (JustCall: profile icon → **APIs and Webhooks**). Staging has them already; set them on production at release. Also check that `AUTH_URL` is the environment's public URL: the note written on each JustCall contact links to `<AUTH_URL>/organizations/<id>` (without `AUTH_URL`, a deployed build writes the note with no link; it never takes the address from the request's headers). Without the key and secret the export answers "JustCall export is not set up on this server", and nothing is sent.

**2. Migration.** `drizzle/0012_justcall_export.sql`: a new `history_kind` value `justcall_export` (`ALTER TYPE … ADD VALUE`, not used in the same migration) and three nullable columns on `leads` (`justcall_contact_id` text, `justcall_exported_at` timestamptz, `justcall_exported_by_id` uuid with a foreign key to `users`, `ON DELETE SET NULL`). No default, no table rewrite; the previous release ignores them, so a rollback of the app needs nothing (a rolled-back app would show a `justcall_export` timeline row as a plain status line).

**3. Check it on staging.** Staging's JustCall key is the team's real account, so an export there creates or updates **real JustCall contacts** that every agent sees. Use a test organization with a number you own:

1. Add an organization by hand on staging with a person name, a phone you own and an email; open its record. The **JustCall** row says "Not in JustCall yet".
2. **Export to JustCall**. The row says "In JustCall since …", the timeline says "Exported to JustCall by <you>", and an open Organizations table shows "In JustCall" on the row. In JustCall → Contacts the contact has the person's name, the organization as company, the number and the note "ProperlyPR CRM · New · Unassigned · <record link>".
3. Edit the person's name in the CRM and choose **Update in JustCall**: the same contact changes (no second contact). JustCall adds notes rather than replacing them, so since unit 2.4c the CRM adds a note only when it says something new: press **Update in JustCall** twice more and the contact's notes should still end with exactly one "ProperlyPR CRM · …" line for the current status and rep (notes left by earlier presses before 2.4c stay; the CRM never removes notes). Then change the lead's status and press Update once: one new line with the new status.
4. Select it with a do-not-call lead on Organizations and **Export to JustCall**: the result lists the do-not-call lead as "Do not call: never sent to JustCall", and JustCall has no contact for that number from this export.
5. Delete the test contact in JustCall afterwards (since unit 2.12 the CRM deletes a contact only when its lead becomes do not call, paused or trashed).

**Rate limits.** JustCall allows a number of API requests per hour and per minute (by plan; the team's key reported 3,600 an hour and 60 a minute on 2026-12-20). A new contact takes two requests (look up the number, create), an update two or three (since unit 2.4c the contact's notes are read first). The export waits when the per-minute allowance is used up, stops when the hourly one is (saying when it resets), and stops after 2 minutes in any case; the leads not reached are listed as "Not sent", to export again. So 200 new leads at once may take two or three goes.

**What the errors mean.** "JustCall refused the CRM's API key (HTTP 401)": the key or secret on `crm-app` is wrong or was revoked; the export stops at the first lead. "JustCall's API rate limit was reached" / "hourly API limit … used up": wait and export the rest. "JustCall had a problem (HTTP 5xx)" or "didn't answer within 15 seconds": JustCall's side; that lead is skipped and the rest go on. "JustCall refused it (HTTP 400): …": JustCall's own reason for that contact. The app never logs or shows the key or the secret.

## Click-to-call through JustCall

Since unit 2.6, **Call** on the organization record, the lead slide-over and Today's Next up opens JustCall with the lead's number filled in (on a computer, since unit 3.33, always in the dialer dock inside the CRM page, never JustCall's own window: see "Always-on dock (unit 2.14)" below and `docs/architecture.md`, "Phone buttons always use the dock (unit 3.33)"), and the timeline says "Call started by <rep> through JustCall". The server decides first: do-not-call leads and leads paused by an open "Phone matches a do-not-call lead" Review item are refused, and the screens show no Call button for them. How it works: `docs/architecture.md`, "Click-to-call (unit 2.6)".

**1. Nothing to set on `crm-app`.** No variable or key is used: JustCall's API can't start a call for a person, so the CRM opens JustCall in the rep's browser or phone instead. (`JUSTCALL_DIALER_URL` and `JUSTCALL_APP_CALL_URL` exist for the end-to-end tests only and are ignored by a deployed build.)

**2. Migration.** `drizzle/0013_justcall_call.sql`: one `ALTER TYPE "history_kind" ADD VALUE 'justcall_call'`, nothing else, safe in Railway's pre-deploy step. A rolled-back app would show a `justcall_call` timeline row as a plain status line.

**3. What each rep needs in JustCall** (once per person and device):

- **Same email.** Their JustCall login must be their CRM sign-in address (decisions.md, JustCall), so the call that comes back through the webhook is theirs.
- **On a computer:** be signed in to JustCall in the dialer dock at the bottom right of the CRM (since unit 2.6b; the dock's frame is https://app.justcall.io), with the microphone allowed for the CRM's address. Since unit 3.33 Call always hands the number to the dock and never opens a window; if the dock isn't ready yet the number waits in the open dock until it is (up to 3 minutes). The only way to JustCall's separate window on a computer is the dock's "Open JustCall in a window" link (for a browser where the dock can't work, e.g. the microphone blocked for the CRM). Reps who use the JustCall desktop app can turn on "Open desktop apps via your CRM" (JustCall → Settings → My Dialer → Dialer Setting → Call Experience; needs the JustCall Chrome extension and desktop app 5 or later) so JustCall hands web-dialer calls to the desktop app; that is JustCall's setting and was not tried.
- **On a phone:** the JustCall app installed and signed in. Call opens it with `justcall://app/call?number=+1…`; if nothing opens, the "Open JustCall's dialer" link opens the web dialer instead.

**4. Check it on staging** (with a number you own; it starts a real call only when you press dial in JustCall):

1. Open a test organization's record whose phone is your own number. Its Contact section shows the number and **Call**.
2. On a computer, press **Call**: the dialer dock opens with your number handed to JustCall's dialer in it (country +1, the US flag; since unit 3.33 no separate window opens). The timeline says "Call started by <you> through JustCall".
3. Dial, answer, hang up and set a disposition in JustCall: the webhook moves the lead's status as before (done rule justcall-sync 1).
4. On an Android phone and on an iPhone, press **Call** on the record and on Today's Next up: the JustCall app should open with the number. Note what happens on each (JustCall's team reported this link failing on iOS in one other app; the "Open JustCall's dialer" link is the fallback).
5. Mark the test lead do not call: the Call button disappears, and the record shows the do-not-call banner.

### Calls and assignment (unit 2.11)

A rep's call to an unassigned lead now claims it for that rep ("Assigned to <rep> by their call" on the timeline); admins can unassign from the record and the slide-over; a call JustCall reports with a do-not-call lead also goes on Review for admins ("Calls with do-not-call leads"). How it works: `docs/architecture.md`, "Claiming by a call", "Unassign" and "Review", "Unit 2.11".

**1. Nothing to set on `crm-app`.** No new variable.

**2. Migration.** `drizzle/0019_dnc_call.sql`: one `ALTER TYPE "review_reason" ADD VALUE 'dnc_call'`, nothing else, safe in Railway's pre-deploy step. The code before 2.11 doesn't know the `dnc_call` reason, so resolve open "Calls with do-not-call leads" items before rolling the app back.

**3. Check it on staging** (a rep account whose JustCall login is their CRM sign-in address, and a number you own):

1. As an admin, make a test organization with your number unassigned (Organizations → select it → bulk bar "Nobody (unassign)", or the record's **Unassign**). Its Rep row says "Unassigned".
2. Sign in as the rep, open the record and press **Call**. The Rep row shows the rep at once, and the timeline "Assigned to <rep> by their call" above "Call started by <rep> through JustCall". An admin with the same record open sees the rep appear without a refresh.
3. As the admin, press **Unassign** on the record (and on the slide-over for another lead): the toast says "Unassigned <org> from <rep>." with Undo, the Rep row says "Unassigned" and the timeline "Unassigned". The rep's own screens have no Unassign button.
4. Dial the same number by hand in JustCall as the rep (not from the CRM). When JustCall's webhook reports the call, the lead is the rep's (if it was unassigned), with the same timeline row by "JustCall".
5. As an admin, mark the test lead do not call, then dial it by hand in JustCall as the rep. The timeline gets "Call received for a do-not-call lead." and Review → "Calls with do-not-call leads" lists the lead ("<rep> called (…) through JustCall, …"). Signed in as the rep, Review and the record don't show it. **Mark resolved** as the admin: the timeline says who resolved it, and the lead stays do not call.
6. An admin's own JustCall call to an unassigned lead leaves it unassigned.

### Always-on dock (unit 2.14)

Every signed-in page now has a **JustCall** pill and an **Email** pill in the bottom-right corner, on computers and phones. From them a rep can call any number or email any address, with suggestions from the leads they can see; what is typed is checked against every lead first (do not call, paused, Trash, do not email, unsubscribed, another rep's lead), a lead's number or address goes on that lead's timeline exactly as from the record, and anything else is saved to **Settings → My calls and emails** (docs/architecture.md, "Always-on dock (unit 2.14)").

**1. Nothing to set on `crm-app`.** No new variable. Gmail sending uses the 2.10 permission (since 2.15 the shared mailbox, hunza.k@properlypr.com); JustCall uses the 2.6b dock and the 2.6 app link.

**2. Migration.** `drizzle/0021_dock_outreach_log.sql`: one new table `outreach_log` with its foreign key to `users` (on delete set null) and two indexes; nothing existing changes, safe in Railway's pre-deploy step. A rolled-back app simply doesn't use the table.

**3. Check it on staging** (a rep account signed in to JustCall in the dock on a computer and to the JustCall app on a phone, Gmail connected, a number and an address you own):

1. On a computer, on Today, Organizations, a record, Review and Settings: both pills sit in the bottom-right corner and nothing on the page is hidden under them once you scroll to the end. Press `?`: the shortcuts list "c" and "e". Check dark mode too.
2. Press the **JustCall** pill (or `c`). Type part of a test organization's name whose phone is your own number: the suggestion shows the organization, contact and number. Pick it, press **Call**: the number appears in JustCall's dialer in the dock (note whether it dials by itself or needs JustCall's call button, as in 2.6b). The record's timeline says "Call started by <you> through JustCall" (and "Assigned to <you> by their call" if it was unassigned and you are a rep).
3. Type a second number you own that is on no lead and press **Call**: it reaches JustCall's dialer; **My calls and emails** (link in the dock, or Settings) lists it. When JustCall's webhook reports that call, it shows on Review → unmatched calls for admins, as before.
4. Type the number of a do-not-call test lead (by hand, any format): the dock says "That number belongs to a do-not-call lead. The CRM won't call it." and nothing reaches JustCall. Its suggestion shows "Do not call" and can't be picked. As a rep, type the number of another rep's test lead: "That number belongs to a lead assigned to another rep."
5. On an Android phone and an iPhone: tap the **JustCall** pill, pick the test organization, tap **Call**: the JustCall app opens with the number (the dock never opens a browser tab). Note what each phone does.
6. Press the **Email** pill (or `e`). Type part of the test organization's name in To, pick it, write and **Send**: it arrives from ProperlyPR <hunza.k@properlypr.com> (since 2.15; before, your own mailbox), a copy is in hunza.k's Sent folder, and the record's timeline shows "Email sent by <you>". Then send one to an address of yours that no lead has: it arrives from the same mailbox and shows in your **My calls and emails**. Then type a do-not-call or do-not-email test lead's address by hand: Send is refused with the reason and nothing arrives.
7. As an admin, open Settings → **Calls and emails from the dock**: everyone's unmatched calls and emails, with who.

## Instantly webhook

Unit 2.7 (docs/architecture.md, "Instantly"). Nothing to register by hand in Instantly: an admin opens Settings → Instantly on that environment and clicks "Connect webhooks". The CRM creates one subscription for every event, pointing at `AUTH_URL` + `/api/instantly/webhook`, with a secret header only that environment can check. Staging and production each connect their own. "Remove" deletes it in Instantly.

Checking it on staging:

1. Settings → Instantly → Connect webhooks: the connection shows "Active in Instantly" with staging's address.
2. In Instantly, add a mock lead whose email is a mailbox you can read and which is also a lead's working email in the CRM, to a test campaign, and send.
3. Open that lead's record: "Instantly: Email sent" (and "Email opened" once you open it) appear on the timeline without a refresh.
4. Reply to the email: the status moves to Email requested (if it was below it) and the timeline shows "Replied: …".
5. Reply "stop" from another test lead, or unsubscribe with the link: "Do not email · …" shows, the Email button is gone, and the latest deliveries on Settings → Instantly show "Removed from Instantly's campaigns".
6. If deliveries show "Refused (401)", Instantly isn't sending the secret header: remove and connect again, and report it.

Add to Instantly campaign (unit 2.8; needs `campaigns:read` on the key), checking it on staging:

1. Settings → Instantly → Campaigns lists Instantly's campaigns with their status. Assign a test campaign to yourself ("Assign reps to …", tick yourself, Save reps): the row shows "Rep: <you>".
2. On a lead whose working email is a mailbox you can read, press "Add to Instantly campaign" (the Instantly row on the record or the slide-over), pick the test campaign, and add. The row shows "In Instantly campaign “…” since …" and the timeline "Added to Instantly campaign “…” by <you>". In Instantly the lead is in that campaign with its name, company, phone, website and the custom variables `crm_link` (opens the record) and `crm_status`.
3. Press it again with the same campaign: "already in" and nothing new on the timeline; Instantly still has one lead.
4. Mark another test lead do not email: the record has no Add button, and adding it from the bulk bar on Organizations with another lead refuses it ("Do not email…") and adds the other.
5. Let the campaign send to the first lead and unsubscribe with the link: the record no longer shows the campaign, and the deliveries show "Removed from Instantly's campaigns".
6. As a rep with no campaign assigned, the picker says none are assigned.

Replies from Instantly (unit 2.9; needs `emails:read` and `emails:create` on the key, which staging's key has; no new variable; migration `0018_instantly_replies` runs with the deploy), checking it on staging:

1. Settings → Instantly → Campaigns: the test campaign's row shows "Sends from: <its mailbox>" (or "mailboxes chosen by tag").
2. With the webhooks connected and the test campaign assigned to you, let it send to a lead whose working email is a mailbox you can read. Reply to that email from the mailbox.
3. Keep the lead's record open: within a few seconds "Instantly conversation" shows the campaign's email and your reply, oldest first, with the mailbox, the time in ET and the campaign, without a refresh. On Settings → Instantly the reply's delivery shows as before; if the conversation didn't appear, press "Check Instantly" on the record and report what it says. Also report whether the reply appears once or twice, and, in the reply delivery's stored payload (`instantly_webhook_events.payload` on staging's database), whether its `email_id` is the reply's id in Instantly or the campaign email's (the CRM assumes either can happen; see docs/architecture.md, "Replies from Instantly", "Not verified").
4. Press Reply on your reply: the panel says "Reply to <Org>", From the campaign mailbox ("Instantly mailbox"), To your address, subject "Re: …". Write a line and Send: the toast says "Reply sent to … from <mailbox> through Instantly.", the conversation shows it as "Replied via Instantly by <you>" and the timeline "Replied via Instantly (<mailbox>) by <you>: “Re: …”". The status, rep and do-not flags don't change.
5. In your mailbox the reply arrives from the campaign mailbox, in the same thread; in Instantly's Unibox it is in the lead's conversation. Press "Check Instantly": still one reply (not two).
6. Reply "stop" from the mailbox: the lead becomes do not email; the conversation keeps the messages, the Reply buttons are gone and it says "No replies from the CRM: …".
7. As a rep without the campaign assigned, the lead's conversation shows none of that campaign's messages.

### Small follow-ups (unit 2.13)

A cooldown on "Check Instantly", "Use as working email" next to the published email, and the Status field's two links turned into buttons. How it works: `docs/architecture.md`, "Check Instantly cooldown", "Use as working email" and "Lead record". No new variable and no migration. The cooldown is counted in each instance's memory: with more than one `crm-app` instance a person could check a little more often than the limit, and a deploy forgets the counts. The limit is per person, while Instantly's 20 reads a minute are shared by the whole workspace, so several people pressing hard in the same minute can still reach Instantly's limit (the CRM then waits it out).

Check it on staging:

1. On a lead with a working email, press **Check Instantly**, wait for its toast, and press it again at once. The button says "Check again in N s", is greyed out, counts down, and a toast says "Instantly was checked for this lead less than 30 seconds ago."; after the count it says "Check Instantly" again and works. Another person can check the same lead meanwhile.
2. Press **Check Instantly** on ten different leads within a minute; the eleventh says "You've checked Instantly 10 times in the last minute …" with the wait. A reply arriving from Instantly in that minute still shows on its lead's record by itself.
3. On a test lead with no working email and a published email (set one with Edit details, or import one), the Published email row has **Use as working email**. Press it: "Use info@… as the working email? The CRM will send to it." with Cancel and **Use as working email**. Confirm: the toast says "… is now the working email.", the Working email row shows it with **Email**, the Instantly row has **Add to Instantly campaign**, the Published email row is unchanged, and the timeline says "Working email set from the published candidate by <you>: …". Do the same in the slide-over on another lead.
4. On a lead whose published email is a do-not-email lead's address (unsubscribe a test address first), confirming says the address unsubscribed and nothing changes.
5. On a record and in the slide-over, "Change status with a note" and "Mark do not call" under Status are outlined buttons (the second in red) and work as before. On a phone they sit on one or two rows, nothing scrolls sideways.

### The lead's time and yours (unit 3.0)

Nothing to set: no migration, no variable. The lead's zone is worked out from the mailing address and the phone on each screen; yours is the browser's. To check on staging: open an organization with a full US address and see both clocks under Contact, then one with no address and no phone ("Lead's time unknown"), and set an agreed time on a lead to see it in the lead's zone and yours.

### Tasks (unit 3.1a)

Tasks on a lead, due in Pakistan time. How it works: `docs/architecture.md`, "Tasks (unit 3.1a)". No new variable.

**1. Migration.** `drizzle/0022_tasks.sql`: five new `history_kind` values (`task_created`, `task_completed`, `task_edited`, `task_deleted`, `task_cancelled`; `ALTER TYPE … ADD VALUE`, none used in the same migration, so it runs inside the migration's transaction) and one new table `tasks` with check constraints, two indexes and foreign keys to `leads` and `organizations` (`ON DELETE CASCADE`) and to `users` (`ON DELETE SET NULL`). Nothing existing is rewritten, so it is safe in Railway's pre-deploy step (`npx tsx src/db/migrate.ts`). A rolled-back app ignores the table. It doesn't know the five new timeline kinds, so it shows each task row as "<person> moved it from <status> to <same status>" with the task's text under it; misleading, but nothing breaks, and the rows read correctly again after a redeploy.

**2. Check it on localhost** (release flow above):

1. On an organization with a US address, press **New task**. The form says "Due (PKT)" and "Enter it in Pakistan time (PKT), wherever you are.", starts at Call back, tomorrow 10:00 AM, and the preview shows the time in PKT and for the lead. Save it: it is under Tasks, soonest first.
2. **Complete** it: it moves under "Show completed (1)", and the timeline says "Task completed by <you>: Call back (due … PKT)". **Reopen** it from there.
3. Add a note with **Also add a task**: one submit adds both, and the status doesn't change.
4. Sign in as a rep on an unassigned lead with an admin's task: it shows, with no Complete, Edit or Delete. The rep's own task has them.
5. **Mark do not call** on a lead with a Call back and a Custom task: the Call back task shows as cancelled with one timeline line "Cancelled 1 open task: the lead is do not call"; the Custom task stays open and says "Do not call: no call or email from this task."
6. On a phone, the Tasks section and its form don't scroll sideways.

### Today's tasks and the bell (unit 3.1b)

Open tasks on Today and a live notification bell. How it works: `docs/architecture.md`, "Today and the bell (unit 3.1b)". No new variable.

**1. Migration.** `drizzle/0023_task_bell.sql`: three nullable columns with no default, `users.tasks_seen_at` (timestamptz), `tasks.assigned_by_id` (uuid) and `tasks.assigned_at` (timestamptz), and a foreign key from `tasks.assigned_by_id` to `users` (`ON DELETE SET NULL`), checked against a column that is empty when it is added. No table is rewritten and the locks are brief (the `tasks` table is days old and small), so it is safe in Railway's pre-deploy step (`npx tsx src/db/migrate.ts`). The previous release ignores the columns. Tasks it writes after the migration (during the deploy's overlap) have no `assigned_at`; the bell then uses who made them and when, as for tasks written before 0023. Nothing to back-fill: until a person first opens the bell, any open task someone else gave them counts as new once.

**2. Check it on localhost** (release flow above):

1. As a rep with an overdue task, one due later today (Pakistan time) and one next week: Today's "Your tasks" lists them in that order, the first in red with "Overdue · 2 h"; the bell (top right on a computer, next to Menu on a phone) shows 2.
2. As an admin, give that rep a task (New task, "For"): the rep's bell goes to 3 without a reload. The rep opens the bell: "Assigned to you" lists it, and the number goes back to 2.
3. Complete the overdue task from Today: the row goes at once and the bell drops to 1, on the rep's phone too if it is signed in.
4. As an admin, "Everyone's tasks" on Today lists every open task by owner.
5. A task on a do-not-call lead says "Do not call: no call or email from this task." and has no Call or Email.
6. On a 320 px wide phone, the header with the bell doesn't scroll sideways.

### Notifications in the bell (unit 3.2a)

A rep's bell also lists notifications: a lead given to them by someone else, a Review item on a lead of theirs, and a JustCall call of theirs that matched no lead. In the app only; nothing is emailed, texted or pushed. How it works: `docs/architecture.md`, "Notifications (unit 3.2a)". No new variable, nothing to configure.

**1. Migration.** `drizzle/0024_notifications.sql`: one new table `notifications` with foreign keys to `users` (`user_id` cascade, `actor_id` set null), `leads` (cascade) and `review_items` (set null), a check constraint on `kind`, and three indexes (one partial unique). Nothing existing is altered or rewritten, so it is safe in Railway's pre-deploy step (`npx tsx src/db/migrate.ts`). The previous release ignores the table; during the deploy's overlap, assignments and Review items written by the old instance notify nobody. Nothing to back-fill: notifications start from the release.

**2. Check it on localhost** (release flow above):

1. As an admin, give a rep a lead (bulk "Assign rep" on Organizations, or the slide-over). The rep's bell goes up by one without a reload; the bell lists "Lead assigned to you", the organization, and "By <admin> · <date and time> PKT", tinted and marked "New".
2. The rep taps it: the lead opens and the bell's number drops. A rep who takes a lead with "Assign to me" gets nothing.
3. On a lead of the rep's, set JustCall's "Wrong / Bad Number" (or edit the phone to a do-not-call lead's number): the rep's bell shows "Review item: …".
4. Give that lead to another rep: the first rep's row stays and says "This lead is now another rep's, so it can't be opened."
5. With the rep signed in on a phone and a computer, "Mark all read" on one clears the bell on the other.
6. An admin's bell lists only notifications meant for that admin.
7. The rep calls a number no lead has: their bell shows "Review item: Call that matched no lead", "Your call to …". Tapping it opens Review with that call highlighted.

### Leaving outreach automatically (unit 2.12)

When a lead becomes do not call, paused or trashed (and, for Instantly, do not email or Email allowed No), the CRM deletes its JustCall contact and takes it out of the Instantly campaigns it put it in, after the response, with three attempts; a failure is shown on the record and goes on Review for admins. How it works: `docs/architecture.md`, "Leaving outreach automatically". No new variable: it uses `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET` and `INSTANTLY_API_KEY` as they are (the Instantly key's `leads:all` scope covers deleting a lead).

**1. Migration.** `drizzle/0020_outreach_removals.sql`: new enum values (`history_kind` `outreach_removed`, `history_source` `crm`, `review_reason` `removal_failed`; `ALTER TYPE … ADD VALUE`, none used in the same migration) and a new table `outreach_removals` (indexes, check constraints, a partial unique index for one queued or running removal per lead and place, foreign keys to `leads` with `ON DELETE CASCADE` and to `users` with `ON DELETE SET NULL`). Nothing existing is rewritten. The previous release ignores the table; a rolled-back app would show the CRM's timeline rows as plain lines.

**2. Deploying does not remove anything by itself.** Leads that were already blocked keep their JustCall contacts and campaigns until the back-fill below.

**3. Check it on staging.** Staging's keys are the team's real JustCall and Instantly accounts, so use a test organization with a number and an address you own.

1. Add an organization by hand with a phone and a working email you own, **Export to JustCall**, then **Add to Instantly campaign** (a test campaign). The JustCall row says "In JustCall since …", the Instantly row "In Instantly campaign “…” since …".
2. **Mark do not call**. Within a few seconds, without a reload, the JustCall row says "Not in JustCall" and "Removed from JustCall on …: marked do not call.", the Instantly row "Removed from Instantly campaign “…” on …: marked do not call.", and the timeline has both rows by "CRM (automatic)". The lead stays do not call. In JustCall → Contacts the contact is gone **for every agent** (report whether it is: JustCall's docs say a delete by id removes it "only for the associated agent", and the CRM creates contacts for all agents); in Instantly the lead is no longer in the campaign.
3. On another test lead in a campaign, set Email allowed to No (Edit details): it leaves the campaign the same way; its JustCall contact stays.
4. Move a third exported test organization to Trash: Settings → **Leaving outreach** lists its removals as done, "(in Trash)".
5. If a removal fails (wrong key, Instantly down), the row says "Removal from … failed (…); remove it in … by hand." in red, the item is on Review ("Couldn't remove from JustCall or Instantly", admins only), and **Retry** (record or Settings → Leaving outreach) tries again; a removal that works settles the Review item.

**4. The back-fill (once per environment, staging first, then production at release).** An admin opens Settings → **Leaving outreach** and presses **Queue removals for existing blocked leads**. It queues each lead that is do not call, paused, in Trash, do not email or Email allowed No and is still in JustCall or a campaign the CRM put it in, and says how many ("Queued N removals: X from JustCall, Y from Instantly."). They run at once; reload the page to see in the list below how they went. Pressing it again queues nothing new, except that a lead whose removal failed is queued again (it works as a Retry for every failed removal). On staging, note the count and check a few of the leads in JustCall and Instantly before doing it on production.

**What the errors mean.** "JustCall export is not set up on this server" / "Instantly isn't set up on this server": the keys are missing on `crm-app`. "JustCall refused it (HTTP 4xx): …" / "Instantly refused it …": the service's own reason; remove it there by hand or Retry later. A removal shown as "Not needed" ran after the lead stopped being blocked (restored, its pause resolved) and did nothing.

### Sales Dialer campaigns (unit 2.16)

**Add to Sales Dialer** (the JustCall row of the record and the slide-over, and the bulk bar of Organizations and Interested) puts leads into a JustCall Sales Dialer campaign, exporting them to JustCall first if they aren't there yet. A rep is offered the active campaigns JustCall assigns to their email; admins every active campaign. A lead that becomes do not call, paused or trashed is taken out of those campaigns by the 2.12 runner. How it works: `docs/architecture.md`, "Sales Dialer campaigns (unit 2.16)".

**Nothing to configure.** It uses `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET` as they are. Campaigns are made and assigned to agents in JustCall, not in the CRM. A rep sees a campaign only when the JustCall agent assigned to it has the same email as their CRM sign-in.

**1. Migration.** `drizzle/0026_sales_dialer.sql`: two new `history_kind` values (`dialer_campaign_added`, `dialer_campaign_removed`; `ALTER TYPE … ADD VALUE`, not used in the same migration), a new table `lead_dialer_campaigns` (foreign keys to `leads` with `ON DELETE CASCADE` and to `users` with `ON DELETE SET NULL`, two indexes and a partial unique index for one open row per lead and campaign), and the check constraint on `outreach_removals.target` dropped and re-added to allow `sales_dialer`. Existing rows all pass the new check, and nothing else is rewritten, so it is safe in Railway's pre-deploy step. The previous release ignores the table; a rolled-back app would show the two new timeline kinds as plain lines. Nothing to back-fill: no lead is in a campaign through the CRM before the release.

**2. Check it on staging** (staging's key is the team's real JustCall account; use a test campaign and a test organization with a number you own):

1. In JustCall, make a test Sales Dialer campaign and assign it to your agent (the same email you sign in to the CRM with).
2. As a rep, open the test lead's slide-over, press **Add to Sales Dialer**: the picker lists your campaign (and not campaigns assigned only to others). Pick it. The toast says it was exported and added (or only added, if it was in JustCall already); the JustCall row says "In Sales Dialer campaign “…” since …"; the timeline "Added to Sales Dialer campaign “…” by <you>". In JustCall's Sales Dialer the number is in the campaign; **note the name JustCall shows** ("<Person> (<Organization>)").
3. Press **Add to Sales Dialer** again with the same campaign: "… is already in “…”", and JustCall's campaign still has the number once.
4. Call it from the campaign in JustCall and set a disposition: the call shows on the record's Calls and the status follows the disposition, as for any JustCall call.
5. **Mark do not call**. Within seconds, without a reload, the JustCall row says "Removed from Sales Dialer campaign “…” on …: marked do not call." and the timeline has the row by "CRM (automatic)". In JustCall the number is no longer in the campaign (the contact itself may stay in Sales Dialer's contacts: the CRM doesn't delete it).
6. A rep with no campaign assigned sees "No Sales Dialer campaigns are assigned to you in JustCall".
7. The removal by number (used when JustCall's own copy of the number was found in the campaign, or the contact id is stale): in JustCall, add a second test number to the test campaign by hand; in the CRM give a test lead that number, **Add to Sales Dialer** (it says "Found in Sales Dialer campaign …"), then **Mark do not call**. Check in JustCall that the number really left the campaign. If it is still there while the CRM says "Removed from Sales Dialer campaign …", report it: JustCall then wants another number format for `phone_number`.

**3. On production after the release:** as an admin, open the picker once: it lists JustCall's active campaigns. Add one test lead you own to a test campaign and remove it with **Mark do not call** as above (step 5), then clear its do not call or move it to Trash.

**What the errors mean.** "JustCall export is not set up on this server": the keys are missing on `crm-app`. "That Sales Dialer campaign isn't active in JustCall any more" / "isn't assigned to you in JustCall": the campaign was completed or reassigned in JustCall; pick another. "JustCall refused it (HTTP 4xx): …": JustCall's own reason for that lead. "JustCall's hourly API limit …, so adding to the Sales Dialer stopped": try the rest after the time it gives. A failed removal is shown in red on the record ("Removal from the Sales Dialer campaigns failed …") and on Review for admins ("May still be in a Sales Dialer campaign"); remove the number from the campaign in JustCall by hand, or press **Retry**.

### New Sales Dialer campaign (unit 3.24)

**New campaign** in the bulk bar's **Add to Sales Dialer** picker (Organizations and Interested) creates a Sales Dialer campaign in JustCall with the name typed (`POST /v2.1/sales_dialer/campaigns` `{ name, country_code: "US" }`), records it so the Sales Dialer page lists it at once, then adds the selected leads exactly as for an existing campaign (same skips, same result panel). See architecture.md, "New Sales Dialer campaign (unit 3.24)".

**Nothing to configure.** Same `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET`. `JUSTCALL_FAKE_OWNER_EMAIL` is read only by the end-to-end fake JustCall; never set it on Railway.

**1. Migration.** `drizzle/0042_dialer_campaigns_created.sql`: one new table `dialer_campaigns_created` (unique `campaign_id`, foreign key `created_by_id` to `users` `ON DELETE SET NULL`). Nothing else changes; it is applied by the release's migrate step like the others.

**2. Check it on staging** (staging's key is the team's real JustCall account: this creates a real campaign; use a name like "CRM test 3.24" and a test organization with a number you own). The create endpoint has not been called on the live account yet, so steps 1 and 2 are the first real test of it:

1. As an admin, select the test organization on Organizations, press **Add to Sales Dialer**, choose **New campaign**, type "CRM test 3.24" and press **Create campaign and add**. The result panel says "Created “CRM test 3.24” in JustCall's Sales Dialer, assigned there to …" and "Added 1 to “CRM test 3.24”." **Report** who JustCall assigned it to (the account owner, the API key's user, or nobody), and its type in JustCall (expected Power Dialer / Autodial).
2. In JustCall's Sales Dialer the campaign exists with the test number in it. Open the CRM's **Sales Dialer** page: "CRM test 3.24" is listed with 1 lead. If JustCall refused the create, the panel shows JustCall's message: **report it word for word** (it settles open questions 180 and 182: whether `country_code` "US" is the right format, and the plan's campaign limit).
3. Do it again with the same name: "No campaign was created: JustCall already has an active Sales Dialer campaign called “CRM test 3.24”…", and nothing new appears in JustCall. If instead a second campaign is created, **report it**: JustCall doesn't list a new campaign as active (its reference shows a new campaign's `status` as "Completed" in the example), so the same-name check and the picker can't see it.
4. Select a do-not-call lead only, choose New campaign with another name: "No campaign was created: none of the selected leads can be added to the Sales Dialer." and nothing appears in JustCall.
5. As a rep, create one for a lead of yours: the panel names who JustCall assigned it to and, if it isn't you, says so; the Sales Dialer page lists it for you.
6. Afterwards, complete or delete the test campaigns in JustCall (the CRM never deletes campaigns), and **Mark do not call** on the test lead to see 2.16's removal take it out as before.

**What the errors mean.** "JustCall didn't create the campaign “…”: JustCall refused it (HTTP 4xx): …": JustCall's own reason (a plan limit, a bad field); nothing was created. "… It may have been created anyway: check JustCall's Sales Dialer before trying again.": JustCall timed out or failed; look in JustCall before pressing again (a retry with the same name is refused once JustCall lists it). "The campaign was created in JustCall, but no lead was added: …": the campaign stays (in JustCall and on the Sales Dialer page); add leads to it later from the picker.

### Follow-up tracks (unit 3.7a-1)

After a call outcome is logged (a status change with a note, or a JustCall disposition), the CRM sets the lead's next step as a dated task for the lead's rep, following the user's follow-up diagram: No answer, Callback requested, Email requested, Not interested and Nurture each have their track; a yes, do not call or Trash stops it; the end of a track moves the lead to Nurture or Closed for now. Four new statuses: Callback requested, Missed meeting, Nurture, Closed for now. How it works: `docs/architecture.md`, "Follow-up tracks (unit 3.7a-1)". No new variable and no timer: nothing runs in the background.

**1. Migration.** `drizzle/0028_follow_up_tracks.sql`: seven new enum values (`lead_status` `callback_requested`, `missed_meeting`, `nurture`, `closed_for_now`; `history_kind` `track_started`, `track_step`, `track_ended`; `ALTER TYPE … ADD VALUE`, none used in the same migration), two new tables (`lead_tracks`, with a foreign key to `leads` `ON DELETE CASCADE`, to `users` `ON DELETE SET NULL`, check constraints and a partial unique index; `follow_up_settings`, one row at most, foreign key to `users` `ON DELETE SET NULL`), and two nullable columns on `tasks` (`track_id`, foreign key to `lead_tracks` `ON DELETE SET NULL`, indexed; `track_step`). Nothing existing is rewritten: safe in Railway's pre-deploy step. Leads keep their statuses; no track is created for existing leads (each starts at its next logged outcome). A rolled-back app would not know the new statuses: leads moved to them in the meantime would need moving back by hand, so roll forward instead.

**2. JustCall.** "Callback Requested" now moves the lead to Callback requested (it was Requested more info). Nothing to change in JustCall.

**3. Check it on localhost or staging** (release flow above):

1. As an admin, open Settings: **Follow-up times** shows 11:00 AM and 3:00 PM ET, each with its PKT time. Try 11:00 and 11:30: "at least an hour apart". Leave the defaults.
2. As a rep, on a lead of yours, **Change status with a note** → No answer: the line under the status says it starts the No answer follow-up. Save with a note. The timeline shows "CRM (automatic): No answer follow-up started. Day 1 is …" and the Tasks list "No answer: Day 3 call, new time of day", due on Day 3 (two days later, Sundays counted) at 11:00 AM or 3:00 PM ET (the one further from now), shown in PKT and the lead's time.
3. Open the form again: "No answer (again)" is offered; saving it without a note asks for one; with a note the timeline says "… logged No answer again" and the step stays the same.
4. Choose **Callback requested** in the Status field: the note form opens with an **Agreed time (ET)** field (required) and its preview. Save: the step "Callback requested: Call at the agreed time" is due at that time (unit 3.7a-2 renamed the track from "Callback").
5. **Email requested** with a note: "Email requested: Send the email within 15 min" is in Today's **Your tasks** at once. **Complete** it: "Email requested: Day 3 call back" follows.
6. **Not interested** with a note: the lead moves to Nurture, and the step "Nurture: First check-in after 90 days" is due 90 days later.
7. Set a lead on a track to **Interested** (any way, even the board): the open step is cancelled and the timeline says "… follow-up stopped: the lead is now Interested.".
8. On staging, set the JustCall disposition "ProperlyPR Sales: No Answer" on a call to a test lead: the No answer track starts as in step 2, with JustCall's row and the CRM's row.

### Follow-up panel and email templates (unit 3.7a-2)

The lead record and the slide-over get a **Follow-up** section showing the running track, the step that is due and what comes next; email steps open the compose panel filled from a template that admins edit on Settings; sending from the step marks it done. Every email still goes from hunza.k@properlypr.com through the shared mailbox (unit 2.15), and nothing is sent without the rep pressing Send. How it works: `docs/architecture.md`, "Follow-up surfaces (unit 3.7a-2)". No new variable and nothing in the background.

**1. Migration.** `drizzle/0029_follow_up_templates.sql`: one new table, `email_templates` (unique `key`, check constraints on key, subject and body, foreign key `updated_by_id` to `users` `ON DELETE SET NULL`), filled with the five default follow-up templates by the migration (`ON CONFLICT ("key") DO NOTHING`, so running it again changes nothing and never overwrites an admin's edit); and one nullable column, `users.phone`, with a check (null or 10 digits). Nothing existing is rewritten: safe in Railway's pre-deploy step. Rolling back the app leaves the table and column unused.

**2. After deploy.** Ask each rep to open **Settings → Your details** and save the phone number leads should call them back on: it is what `{rep_phone}` becomes in follow-up emails. Until they do, the email shows `{rep_phone}` and Send asks them to replace it. (Replaced by unit 5.2: emails are signed ProperlyPR with the company phone an admin sets on Settings → Company phone; see "Draft with AI, and emails signed ProperlyPR" below.)

**3. Check it on localhost or staging** (release flow above):

1. As a rep, open a lead of yours with no follow-up: the **Follow-up** section says "No follow-up running; log an outcome to start one."
2. **Change status with a note** → Email requested. The section shows "Email requested", Day 1 (US Eastern), the four steps with "Send the email within 15 min" due next (PKT and the lead's time), and "Then: … Nurture".
3. Press **Email from template** on that step: the email panel opens with the subject and message filled in ("Hi <first name>, …", the organization, your name and phone), "Follow-up step: Email requested: Send the email within 15 min" above the subject and "Mark this step done when the email is sent" ticked. If you saved no phone, `{rep_phone}` is listed in red and Send says to replace it.
4. Send: the toast ends "Step done: Email requested: Send the email within 15 min."; the timeline shows the email and "Task completed … Done by sending the email “…”."; the section and Tasks show "Day 3 call back" next. The email arrives from ProperlyPR <hunza.k@properlypr.com>.
5. The same **Email from template** button is on the step in Today's **Your tasks**, in the bell and in the record's Tasks, each row marked **Follow-up**. A plain **Email** on that lead offers "Use its template".
6. As an admin, **Settings → Follow-up email templates**: open one, change the subject, **Save template**; the next email opened from that step uses it. Type `{frist_name}`: it is refused and named. **Put back the default** restores the shipped text. A rep's Settings has no templates card.
7. Set the lead to **Interested**: the section says "No follow-up running …" and "Last follow-up: Email requested, stopped …".

### AI email draft from the call (unit 3.7b)

When a call ends with **Email requested** and JustCall's transcript of that call has arrived, the CRM asks the Claude API for the email, from the transcript and the lead's details, and the step's compose panel opens with that draft instead of the template. The rep edits it, or switches back to the template, and presses Send; nothing is sent automatically. The transcript, the call's date, the organization's name, the contact's first name and the rep's name and phone go to Anthropic only, for the draft. How it works: `docs/architecture.md`, "AI email draft (unit 3.7b)".

**1. Variable (the user sets it).** `ANTHROPIC_API_KEY` on `crm-app`, per environment (Anthropic Console → API keys), with `railway variables --set` or the Railway dashboard, never in the repo or `.env` committed anywhere. Until it is set, the job's summary on Settings → **Scheduled jobs** says "Off: AI drafting isn't set up on this server (ANTHROPIC_API_KEY isn't set)." and the step says the email starts from the template. Nothing else to configure; the model is `claude-opus-5-5` unless `AI_MODEL_DRAFTS` says otherwise (unit 3.37).

**2. Migration.** `drizzle/0031_ai_email_drafts.sql`: one new table, `ai_email_drafts` (foreign keys to `leads` and `calls` `ON DELETE CASCADE`, to `tasks` and `users` `ON DELETE SET NULL`; a unique index on `call_id`; check constraints on status, a ready draft's text and attempts). Nothing existing is changed: safe in Railway's pre-deploy step. Rolling back the app leaves the table unused.

**3. In the background.** A new scheduled job, "Draft follow-up emails from call transcripts" (`ai_draft.make`), runs about every 30 seconds on the in-app timer (unit 5.4) and is listed with its last run on Settings → Scheduled jobs (admins), with **Run now**. A draft is usually ready a minute or so after both the outcome and the transcript are in (JustCall sends the transcript with its AI report, often a few minutes after the call).

**4. Check it on staging** (release flow above; it needs a real call with JustCall's AI report):

1. As an admin, Settings → **Scheduled jobs**: "Draft follow-up emails from call transcripts" is listed. Without the key its summary says it's off.
2. As a rep, call a test lead you own through JustCall, talk for a minute (ask for "the case studies by Friday"), and set the disposition "ProperlyPR Sales: Email Requested". On the lead, the Follow-up section's step "Send the email within 15 min" says JustCall hasn't sent the transcript yet.
3. When JustCall's AI report arrives (the call's transcript shows on the lead's Calls panel), within a minute the step shows the **AI draft** chip, "Drafted from the call on … ET: check every word before sending." (since unit 3.37 "Drafted by Claude Opus 5.5 from the call on …"), and its button reads **Email from AI draft** (no reload needed).
4. Press it: the subject and message are Claude's draft, mentioning what was said, signed with your name (and phone, if saved under Settings → Your details); since unit 5.2, signed "ProperlyPR" with the company phone instead. **Use the template instead** puts the template back; **Use the AI draft again** returns. After editing, switching asks first.
5. Edit a word and **Send**: the toast ends "Step done: Email requested: Send the email within 15 min."; the email arrives from ProperlyPR <hunza.k@properlypr.com> as edited.
6. Log **Email requested** in the CRM on a lead with no JustCall call: the step says no call was found and the email starts from the template.

**What the lines mean.** "couldn't draft … (Anthropic refused the API key (ANTHROPIC_API_KEY))": the key is wrong or revoked; set a new one. "… it will try again in a few minutes": Anthropic was busy or slow; up to three tries. "(Claude declined to write it)" or "(the answer was cut off …)": not tried again for that call; send from the template.

### Follow-up track 2: Meeting booked and Missed meeting (unit 3.7c)

Meeting booked (with the meeting time) and Missed meeting, logged with a note or as a JustCall disposition, now start their own follow-ups instead of only stopping the running one: Meeting booked → invite and email within 15 minutes → confirm the day before → call and email the link the morning of; Missed meeting → call after 5 minutes → email new times after 15 → call the next day → Day 3 email → Day 7 final call → Nurture. Five new email templates; no AI drafts for them; the CRM sends no calendar invites and no email by itself. How it works: `docs/architecture.md`, "Follow-up track 2 (unit 3.7c)". No new variable and nothing new in the background.

**1. Migration.** `drizzle/0033_meeting_tracks.sql`: the `lead_tracks_kind_known` check is dropped and added again allowing `meeting` and `missed_meeting` as well (every existing row already satisfies it), and the five new templates are inserted into `email_templates` (`ON CONFLICT ("key") DO NOTHING`, so running it again changes nothing and never overwrites an admin's edit). No column changes: safe in Railway's pre-deploy step. Rolling back the app is safe until a Meeting booked or Missed meeting track has been started; after that, the old app would not know those rows' kind (roll forward instead).

**2. Check it on localhost or staging** (release flow above):

1. As a rep, on a lead of yours, choose **Meeting booked** in the Status field: "Change status with a note" opens with **Meeting time (ET)**. Enter a time a few days ahead and a note, then save. The Follow-up section shows "Meeting: …" and three steps: "Invite and email within 15 min" due next, then "The day before the meeting, <date>" and "The morning of the meeting, <date>"; "Then: The meeting itself, held by Hunza …".
2. Press **Email from template**: the invite email is filled with the meeting time in the lead's zone (ET when unknown). Send it: "Email to confirm, the day before" is next.
3. On another lead, **Change status with a note** → **Missed meeting**: five steps, "Call after 5 min" due. Log **No answer** with a note: "Email new times after 15 min" is due; its **Email from template** opens the "Missed meeting: new times" template. Then log **Callback requested** with a time: the Missed meeting follow-up is replaced by Callback requested.
4. As an admin, **Settings → Follow-up email templates** lists ten templates, the five new ones last. The morning-of link email has `{meeting_link}`; a rep's Send waits until the link is pasted in its place.

### Campaign contacts into the CRM (unit 2.17)

**Settings → JustCall** (admins only) imports the contacts of one active Sales Dialer campaign as leads: each number the CRM doesn't have becomes a New lead (organization = the contact's company, else its name), assigned to the campaign's JustCall agent when that agent's email is a CRM user; a number already here is only recorded as in the campaign; a do-not-call number makes no lead and is taken out of the campaign. Calls waiting on Review for numbers that now have one lead are attached to it. On Review, an unmatched call also offers **Create lead from this call** to admins and the rep who made it.

**Nothing to configure.** It uses `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET` as they are.

**1. Migration.** `drizzle/0034_campaign_import.sql`: one nullable `jsonb` column, `outreach_removals.request`. Existing rows stay null; nothing is rewritten. Applied on PGlite only (unit tests and e2e); it runs with the release's other migrations on real Postgres.

**2. Check it on staging** (staging's key is the team's real JustCall account; the contact list endpoint has never been called live from the CRM, so these checks are the first real test):

1. In JustCall, make a test Sales Dialer campaign assigned to your agent (your CRM sign-in email) and load three contacts into it directly in JustCall (not from the CRM): one with a number the CRM doesn't have, with a company if JustCall's form or a custom field offers one; one with the number of an existing test lead; and one with the number of a test lead marked do not call.
2. Before importing, call the first number from JustCall: the call is on Review as "matched no organization".
3. As an admin, **Settings → JustCall**, pick the campaign, **Import contacts**. The panel should say "Created 1 lead, 1 already here, skipped 1."; open each list. Check:
   - the new lead's organization name: the company if JustCall sent one, else the contact's name. If it is the contact's name although you gave a company, JustCall's list doesn't carry the company where the CRM looks (a `company` field or a custom field labelled Company); note which field it is in and tell the developers;
   - the new lead is New, assigned to you, with "Imported from Sales Dialer campaign “…” by <you>." on its timeline, and the call from step 2 on its Calls; the Review item is gone;
   - the existing lead's timeline has "Found in Sales Dialer campaign “…”" and nothing else changed;
   - within a minute, the do-not-call number is no longer in the campaign in JustCall, and that lead's timeline says "Removed from Sales Dialer campaign “…”: marked do not call."
4. Press **Import contacts** again: "Created 0 leads, 2 already here, skipped 1." and nothing new on the timelines.
5. Remove a contact from the campaign in JustCall and import again: if it still shows in "Already here", JustCall lists removed contacts too (harmless; tell the developers so the docs can say so).
6. Call a number no lead has from JustCall as a rep; on Review, as that rep, press **Create lead from this call**: a New lead named after the JustCall contact (or the number), assigned to you, with the call on it. Another rep doesn't see the item.

**3. On production after the release:** as an admin, open **Settings → JustCall**: the campaign list loads. Import a small real campaign first and check a few of the new leads as in step 3 before importing large ones. A campaign of a few thousand contacts may need **Continue the import** once or twice (each run stops after about two minutes).

**What the errors mean.** "JustCall export is not set up on this server": the keys are missing on `crm-app`. "That Sales Dialer campaign isn't active in JustCall any more": it was completed in JustCall. A stop part-way ("JustCall's hourly API limit …" or a JustCall error) keeps what was imported; press **Continue the import** later.

### Notifications, part 2 (unit 3.2b)

Four new jobs on the in-app timer (Settings → Scheduled jobs): at US Eastern midnight, a rep's bell says "Past its due date" for each lead of theirs that went into the Overdue filter (once per lead, ever); when a follow-up step reaches its due time, its owner's bell says "Follow-up due: <step>"; once a day at the time on **Settings → Daily digest** (default 9:00 AM ET) each admin gets "<rep> has N overdue follow-ups" per person with overdue steps, opening Today filtered to that person; and at Eastern midnight read notifications older than 30 days are deleted (unread ones are kept). In the app only. How it works: `docs/architecture.md`, "Notifications, part 2 (unit 3.2b)". No new variable.

**1. Migration.** `drizzle/0035_notifications_part2.sql`: two new tables (`lead_overdue_notices`, `notification_settings`), new nullable columns `notifications.task_id`, `subject_user_id`, `for_day`, `details` and `tasks.due_notified_at`, a partial index on `tasks`, a partial unique index and a check on `notifications`, and the `kind` check widened to `step_due` and `overdue_digest`. It then **marks the backlog as handled** so going live doesn't flood the bells: every lead whose due date is before today (US Eastern, at the moment the migration runs) gets a `lead_overdue_notices` row with nobody told, and every open follow-up step already due gets `due_notified_at`. No existing row is changed otherwise, and no notification is written. Safe in Railway's pre-deploy step. Applied on PGlite only (unit tests and e2e); it runs with the release's other migrations on real Postgres. A lead or step that comes due after the migration and before the new server's first tick is announced on that tick (catch-up).

**2. Check it on localhost, then staging** (the timer must be on: `DISABLE_SCHEDULED_JOBS` unset):

1. As an admin, **Settings → Scheduled jobs** lists "Tell reps about leads past their due date", "Tell reps when a follow-up step is due", "Send admins the daily digest of overdue follow-ups" and "Delete read notifications after 30 days", each with Run now. **Settings → Daily digest** shows 9:00 (ET) with its time in PKT.
2. Step due: on a test lead of a test rep, log **No answer** with a note; in the lead's Tasks edit the Day 3 step's due time to two minutes from now. Within a minute of that time the rep's bell goes up without a reload and lists "Follow-up due: Day 3 call, new time of day" with the organization; tapping it opens the lead. Nothing more arrives for that step.
3. Past its due date: on another test lead of the rep, set the Due date to yesterday; as an admin press **Run now** on "Tell reps about leads past their due date" (or wait for midnight ET). The rep's bell shows "Past its due date", the organization, "Was due <date> · … PKT". Move the date to tomorrow, and after it has passed run it again: nothing new (once per lead).
4. Digest: with the rep's step from 2 overdue, as an admin press **Run now** on the digest job: your bell lists "<rep> has 1 overdue follow-up"; tapping it opens Today with "<rep>'s tasks". Run now again the same day: "Today's digest has gone already." Set **Daily digest** to a time a few minutes ahead on another day and see it arrive by itself.
5. **On production after the release:** Settings → Scheduled jobs shows the four jobs' first runs (the past-due and clean-up jobs run at start-up once, then at midnight ET); the past-due job's first run should say "No lead went past its due date." (the migration marked the backlog).

### Sales inbox (unit 5.1)

The sidebar's **Sales inbox** is now a page: every reply that unit 5.4 put on a lead, newest first, unread in bold per person, with search and filters, the open email with its thread, Reply, Open the lead and Mark unread; its **Emails due** tab lists the follow-up emails due today or overdue, each opening its template. `/emails-due` opens that tab (unit 5.1b took the sidebar's own Emails due entry out; the tab is the way in). Admins see every lead's emails; reps their own and unassigned leads'. Mail on no lead stays on Review. How it works: `docs/architecture.md`, "Sales inbox (unit 5.1)". No new variable, no new job; it reads what 5.4's inbox poll stores, so it needs 5.4 working (hunza.k@properlypr.com connected with read permission).

**1. Migration.** `drizzle/0036_sales_inbox.sql`: one new table, `received_email_reads` (who has read which received email; primary key person and email, both deleted with the person or the email), and an index. Additive; no existing row changes and nothing is marked read, so every reply already in the CRM starts unread for everyone (open question 120). Safe in Railway's pre-deploy step. Applied on PGlite only (unit tests and e2e); it runs with the release's other migrations on real Postgres.

**2. Check it on localhost, then staging** (5.4's poll on: the timer running, hunza.k connected with reading on):

1. As a rep, open **Sales inbox** and leave it open. From a mailbox you can read, write to hunza.k@properlypr.com from the address of one of the rep's test leads. Within about a minute the email appears at the top without a reload: tinted, sender in bold, the subject, the first line, the organization and the rep's name. The tab's number goes up.
2. Open it: the whole text, "Not answered yet", the thread on this lead, and the row turns read. Sign in as another person who can see the lead (an admin) and see it still unread for them. Back as the rep, press **Mark unread**: back to the list, unread again.
3. Open it and press **Reply**: the compose panel has To and "Re: …"; send. In the reading mailbox the reply is in the same conversation; in the CRM the email shows "Answered <time> PKT", the thread shows "Sent by <rep> from the CRM", and the row has "Answered". Press **Unanswered**: it goes. Search for the sender's address and for a word of the subject.
4. **Open the lead** opens the slide-over. On a do-not-email test lead's email the open email says "No Reply: this lead is do not email."
5. As another rep, the first rep's lead's email isn't listed. Write from an address no lead has: it is on Review for admins and in nobody's inbox.
6. **Emails due:** on a test lead of the rep, log **Email requested** with a note; the tab lists "Email requested: Send the email within 15 min"; **Email from template** opens it filled in; send it and the step leaves the list. As an admin the tab lists everyone's, with "For <rep>" and a Rep filter.
7. On your phone: the list, an open email (with "Back to the inbox") and Emails due fit the screen with no sideways scrolling.

### Draft with AI, and emails signed ProperlyPR (unit 5.2)

Every compose panel for an email to a lead (the record, the slide-over, a step, Emails due, a Reply in the Sales inbox, the dock once a lead is picked) has **Draft with AI**: the rep types what the email is for in one line, or nothing, and the CRM asks Claude for the subject and message from that lead's calls, emails, replies and call outcomes. The draft replaces what was in the panel (**Undo** puts it back); nothing is sent until the rep presses Send, and nothing is stored. Every email the CRM drafts or fills in (these drafts, the follow-up steps' AI drafts and the templates) is now signed **ProperlyPR** with the company phone, never with the rep's name or phone. Emails still go from ProperlyPR <hunza.k@properlypr.com>. No new variable: it uses `ANTHROPIC_API_KEY` from unit 3.7b.

**1. Migration.** `drizzle/0037_company_phone.sql`: one new table, `company_settings` (one row: the company phone, who changed it, when). Then the follow-up templates: every template still holding the text it shipped with is replaced by the new ProperlyPR-signed text; a template an admin edited keeps its words, with `{rep_name}` replaced by "ProperlyPR" and `{rep_phone}` by `{company_phone}`. Nothing else changes; safe in Railway's pre-deploy step. Rolling back the app after it leaves the templates signed ProperlyPR with a `{company_phone}` placeholder the old app doesn't know, so step emails would show it unfilled: put the templates back by hand on Settings if you roll back.

**2. Set the company phone (an admin, once, right after the release).** Settings → **Company phone**: type the number every email should end with and press **Save company phone**; the card shows how emails end. Until it is set, emails end "ProperlyPR" alone. A template an admin had edited that called the rep's phone in a sentence ("call me on {company_phone}") can't be sent from a step until the phone is set or the sentence is edited: Settings → Follow-up email templates, read each template once after the release.

**3. Check it on staging** (needs the real `ANTHROPIC_API_KEY` set on staging):

1. As an admin, Settings → **Company phone**: save a number. The preview reads "Best, ProperlyPR" and the number. As a rep, Settings has no Company phone card, and Your details says the rep's own phone isn't used to sign emails.
2. As a rep, open a test lead of yours that has a call, an email or a reply on record, press **Email**, then **Draft with AI**. Type "send our pricing and two examples" and press **Draft**: "Drafting…" shows for a few seconds, then the subject and message are filled in, with the **AI draft** note "Drafted from what you asked for and …: check every word before sending." (since unit 3.37 "Drafted by Claude Opus 5.5 from what you asked for and …") Read it: it should use only what is on the lead, say "we", and end "ProperlyPR" and the company phone, with no rep name.
3. Press **Undo**: your earlier text is back. Press **Draft with AI** again with the line empty: the natural next email. Edit a word and **Send**: it arrives from ProperlyPR <hunza.k@properlypr.com> as edited.
4. In the Sales inbox, open a reply on a test lead and press **Reply**, then **Draft with AI**: the draft answers that email and the subject stays "Re: …".
5. Open the dock's Email pill, pick a test lead in To, **Draft with AI**: a draft for that lead.
6. On a do-not-email test lead there is no Email button, so no Draft with AI. Leads that can't be emailed are refused by the server before anything goes to Anthropic (covered by the automated tests).
7. From an Email requested step, **Email from template** (on a lead with no call): the template ends "ProperlyPR" and the company phone.
8. On your phone: the compose panel with the instruction line, the draft and its note, and the Company phone card, fit the screen with no sideways scrolling.

**What the lines mean.** "AI drafting isn't set up on this server (ANTHROPIC_API_KEY isn't set)": set the key (unit 3.7b, step 1). "The CRM couldn't draft this email (…)": Anthropic refused or timed out; the rep's text is unchanged; try again or write it. "You asked for 20 drafts in the last 10 minutes. Try again in … min.": the per-person limit; wait the minutes it says.

### Meetings (unit 5.6)

Each rep (and admin) connects **their own Google Calendar** on Settings → "Your Google Calendar". On a lead's record, **Book a meeting** shows their free times (from their calendar) over the lead's next ten working days, 9 AM to 5 PM in the lead's time, with Pakistan time under each; picking one adds the meeting to their calendar with the lead as guest (and Hunza or anyone else they add), a Google Meet link, the organization in the title and the CRM link in the description. **Google Calendar sends the invite** (the CRM sends no email of its own); the lead moves to Meeting booked with the meeting time, so the Meeting booked follow-up starts. Reschedule and Cancel on the record change the event (Google tells the guests). A meeting moved or deleted in Google Calendar is read back within about two minutes: a move changes the meeting's time, a cancellation is shown and the rep is asked what to log (the status never changes on its own). Meetings show on the record, on Today ("Your meetings") and on the new **Meetings** page, where the outcome (held, no-show, rescheduled) is logged afterwards. How it works: `docs/architecture.md`, "Meetings (unit 5.6)". No new environment variable: it uses the sign-in's Google OAuth client (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) and `AUTH_SECRET` to encrypt the tokens.

**1. Google Cloud (the user's step, before the release).** In the Google Cloud project of the CRM's OAuth client:

1. **APIs & Services → Library → Google Calendar API → Enable.** Without it, connecting says "Google Calendar isn't switched on for the CRM yet (the Google Calendar API isn't enabled in its Google Cloud project)" and nothing is stored.
2. **Google Auth Platform → Data access (OAuth consent screen → Scopes) → Add or remove scopes**: add `https://www.googleapis.com/auth/calendar.events` ("View and edit events on all your calendars") and `https://www.googleapis.com/auth/calendar.events.freebusy` ("View your availability in your calendars"). Both are needed: Google's free/busy request doesn't accept `calendar.events` alone. Save. Both are "sensitive" scopes in Google's terms: if the consent screen's audience is "Internal" (properlypr.com only) nothing more is needed; if it is "External", Google may show an unverified-app warning until the app is verified (open question 134).
3. Nothing else: the calendar trip comes back to the sign-in's own `/api/auth/callback/google` on each environment's URL, already registered (as for the shared mailbox).

**2. Migration.** `drizzle/0038_meetings.sql`: two new tables, `calendar_connections` (one row per person: their Google address, encrypted tokens, whether it needs reconnecting) and `meetings` (one row per meeting booked from the CRM), their indexes, and two new values in existing enums (`history_kind` gains `meeting`, `history_source` gains `calendar`). Additive; no existing row changes; safe in Railway's pre-deploy step. Applied on PGlite only (unit tests and e2e); it runs with the release's other migrations on real Postgres. Rolling the app back leaves the tables unused; the enum values can't be removed, which is harmless.

**3. One new scheduled job.** `meetings.sync` ("Read meeting changes from Google Calendar") every 2 minutes, on the in-app timer (unit 5.4). It shows on Settings → Scheduled jobs (admins) with Run now. Nothing to configure. On the Vercel test site the timer is unreliable (as for 5.4; set `DISABLE_SCHEDULED_JOBS=1` there to keep it off).

**4. Check it on localhost, then staging** (the Calendar API enabled and both scopes added; a lead whose working email is a mailbox you can read; your own Google Calendar):

1. As a rep, open a test lead of yours: the Meetings section says "Connect your Google Calendar on Settings…". Go to **Settings → Your Google Calendar → Connect Google Calendar**. Google asks once, for your own properlypr.com account, to "View and edit events" and "View your availability". Untick one box first and continue: Settings says "Google didn't give the CRM permission … leave both calendar boxes ticked. Nothing was stored." Connect again with both ticked: "Your Google Calendar is connected."
2. Back on the lead, **Book a meeting**: the days and free times show in the lead's time (CT, ET…) with PKT under each; a time that is busy in your Google Calendar isn't offered. Pick one, press **Add Hunza**, then **Book meeting**. "Meeting booked…" shows; the record shows the meeting with **Join Google Meet**, the lead is Meeting booked, and the Follow-up section shows the Meeting booked steps with that meeting time.
3. In your Google Calendar the event is there: "ProperlyPR meeting with <organization>", a Meet link, the lead and hunza.k@properlypr.com as guests, and the description with the CRM link and "ProperlyPR" and the company phone (no rep name). In the lead's mailbox the invite arrived **from Google Calendar** (it shows your calendar as organizer; that is Google's own invite).
4. **Reschedule** on the record to another time: the event moves in Google Calendar and the lead's mailbox gets Google's update. **Cancel meeting** with "Missed meeting": the event is gone, the guests get Google's cancellation, and the lead is Missed meeting.
5. Book again, then in **Google Calendar** drag the event to another time. Within about two minutes (or Settings → Scheduled jobs → Run now on "Read meeting changes from Google Calendar") the record shows the new time with "Google Calendar: The meeting was moved…". Delete the event in Google Calendar: within two minutes the record says it was cancelled in Google Calendar and asks what to log; the status hasn't changed. Choose an answer and **Save answer**.
6. **Today** lists a meeting booked for today under "Your meetings"; the **Meetings** page lists upcoming and past meetings (as a rep, only yours; as an admin, everyone's with a person filter). After a meeting's start, **Log outcome** (Held, No-show, Rescheduled).
7. On a do-not-call or do-not-email test lead there is no Book a meeting, with the reason.
8. **Settings → Disconnect calendar**: the CRM no longer appears for your calendar at myaccount.google.com/permissions (for hunza.k@properlypr.com the CRM stays listed, because the shared mailbox uses the same Google permission; the CRM only forgets its copy).
9. On your phone: Settings, the booking panel, the record's meetings, Today and the Meetings page fit the screen with no sideways scrolling.

**What the lines mean.** "Google Calendar isn't switched on for the CRM yet…": enable the Calendar API (step 1.1). "Google didn't give the CRM permission to see your free times and add events…": a calendar box was unticked, or the scopes aren't on the consent screen (step 1.2). "That wasn't your own Google account…": the person chose another account on Google's screen. "Google no longer lets the CRM use your calendar. Connect it again on Settings": the permission was removed at Google or a scope taken away; connect again. "That time isn't free any more…": something was added to the calendar meanwhile; the panel shows the free times again.

### Company meetings calendar (unit 3.19a)

Every meeting booked from the CRM now goes on **one Google Calendar, Hunza's**, with his account as organizer; Google sends the invite to the lead and any guest typed. Reps connect nothing and aren't on the invite; they see their meetings on the lead, Today and Meetings. How it works: `docs/architecture.md`, "Company calendar (unit 3.19a)".

**1. Nothing new in Google Cloud.** The same OAuth client, redirect URI, Calendar API and the two Calendar scopes as unit 5.6 (step 1 of "Meetings (unit 5.6)" above, if not done yet). No new environment variable.

**2. Migration.** `drizzle/0044_company_calendar.sql` creates `company_calendar` (at most one row), adds `meetings.calendar` (existing meetings become `rep`, new ones `company`) and **drops `calendar_connections`**: every rep's stored calendar permission is deleted, so the release disconnects them (a migration, not a startup step). Safe in Railway's pre-deploy step. Until an admin connects the company calendar (step 3), **nobody can book a meeting from the CRM**: the record says the company meetings calendar isn't connected. Meetings already booked on reps' own calendars stay in the CRM marked "No longer synced"; their events are left as they are. Rolling the app back after this migration would need the old table back; don't.

**3. Release day: an admin connects Hunza's calendar, once.**

1. Sign in to the CRM as an admin (Hunza himself is simplest, signed in as hunza.k@properlypr.com).
2. Open **Settings → Company meetings calendar** and press **Connect the company calendar**.
3. On Google's page choose **hunza.k@properlypr.com** (the chooser opens on it) and allow both calendar permissions ("View and edit events", "View your availability"). If someone else is the admin pressing Connect, they need Hunza's Google sign-in for this step.
4. Back on Settings: "The company meetings calendar is connected…", and the card shows **hunza.k@properlypr.com connected <time> by <admin>**. Another account would be accepted if it is a properlypr.com one, so check the address shown.
5. Tell reps they can remove the CRM's old calendar permission at **myaccount.google.com/permissions** if they wish (harmless: the CRM no longer has a token for it). The Settings card's note says the same and counts any meetings left on reps' own calendars; change any still ahead in the rep's Google Calendar, or cancel them in the CRM and book again.

**4. What to check (localhost, then staging, then production):**

1. As a **rep**: Settings has no calendar card and no Connect button anywhere; opening `/api/calendar/connect` by hand returns to Settings with nothing connected.
2. As a rep, on one of your leads with a working email you can read: **Book a meeting** says "Free times on the company calendar (hunza.k@properlypr.com)"; there is no "Add Hunza". Type a guest and book. The record shows "Booked by <you>. On the company calendar (hunza.k@properlypr.com)"; the lead is Meeting booked.
3. In **Hunza's Google Calendar** the event is there with Hunza as organizer, the lead and the typed guest as guests, and **not the rep**. The invite reaches the lead from Google Calendar; the rep's mailbox gets nothing.
4. The rep sees the meeting on **Today** (on the day) and on **Meetings**. An admin's Meetings page lists it with "Booked by <rep>".
5. **Reschedule** and **Cancel meeting** on the record change Hunza's event (the guests get Google's update and cancellation). Move or delete the event in Hunza's Google Calendar: within about two minutes (or Settings → Scheduled jobs → Run now on "Read meeting changes from Google Calendar") the record shows the move, or asks the lead's rep what to log for the cancellation. The company card says when meeting changes were last read.
6. On a phone: Settings (admin), the booking panel, the record's meetings, Today and Meetings fit with no sideways scrolling.

**What the lines mean.** "The company meetings calendar isn't connected…": step 3 wasn't done, or an admin disconnected it. "Google no longer lets the CRM use the company meetings calendar…": the permission was removed at Google or a scope unticked; an admin connects again. "That account can't hold the company calendar…": a non-properlypr.com account was chosen on Google's page. "No longer synced": a meeting booked before this release on a rep's own calendar (or on a company account since replaced); the CRM doesn't change or read its event.

### Files on leads (unit 3.6)

Files on a lead (PDF, Office documents, images, text and CSV, up to 25 MB) live in a **private Railway Storage Bucket** in the CRM's Railway project (done rules files.md 1; decisions.md "Files storage"). The orchestrator can't set Railway variables from here: **the user does steps 1 and 2**, per environment (staging first, then production). Until then the code runs and keeps files on the container's local disk (lost on every deploy), and Settings says so.

**1. Create the bucket.** In the Railway dashboard, open the CRM's project and the environment (staging first), and add a **Bucket** (Railway Storage Bucket) to the project canvas. Name it e.g. `crm-files`. Railway buckets are private; leave it that way. Each environment gets its own bucket and credentials; repeat for production.

**2. Give `crm-app` the five variables.** The bucket's **Credentials** tab shows its endpoint, bucket name, region, access key id and secret access key, and Railway exposes them as variables on the bucket (`ENDPOINT`, `BUCKET`, `REGION`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, per Railway's storage-buckets docs at the time of writing; use the names the dashboard shows if they differ). On the `crm-app` service → **Variables**, add references to them (never paste the values into the repo):

| Variable on `crm-app` | Value (a reference to the bucket's variable, where the bucket is named `crm-files`) |
| --- | --- |
| `S3_ENDPOINT` | `${{crm-files.ENDPOINT}}` (an `https://…` URL) |
| `S3_BUCKET` | `${{crm-files.BUCKET}}` |
| `S3_ACCESS_KEY_ID` | `${{crm-files.ACCESS_KEY_ID}}` |
| `S3_SECRET_ACCESS_KEY` | `${{crm-files.SECRET_ACCESS_KEY}}` |
| `S3_REGION` | `${{crm-files.REGION}}` (or leave unset for `auto`) |

Railway redeploys the service. Settings → **Files** should now say "Files are stored in the Railway bucket." If it warns that some storage variables are missing, one of the four is empty. The CRM addresses the bucket path-style (`<endpoint>/<bucket>/<key>`); Railway's docs say newer buckets use virtual-hosted URLs, so check step 4.1 works before production (open question 352 if it doesn't).

**3. Migration.** `drizzle/0050_lead_files.sql` adds `lead_files` and the two timeline kinds; it runs with the deploy like every migration. Nothing else to do.

**4. What to check (staging, then production):**

1. As a rep, on one of your leads (record and slide-over): **Add files** with a PDF, a photo and a .docx together; each shows progress and then appears with its size, your name and the time. The timeline says "<you> added proposal.pdf".
2. Rename a program or a zip to `.pdf` and add it, and add a file over 25 MB: both are refused with "Only PDF, Office documents, images, text and CSV files, up to 25 MB…" and the reason.
3. **Download** the PDF: it saves as proposal.pdf. **View** the photo: it opens in a new tab. The address in that tab stops working after 10 minutes, and for anyone else.
4. A second rep who can't see the lead sees no files anywhere; an admin sees them. **Remove** your own file (confirm): it leaves the list at once and the timeline says "<you> removed …"; another rep's file has no Remove for you, and does for an admin. A second open tab updates by itself.
5. In the Railway bucket's file browser the objects are named `leads/<lead id>/<file id>`, with no file names. The purge job ("Delete removed files after 30 days", Settings → Scheduled jobs) runs each night; a removed file's object goes 30 days after removal.
6. On a phone: the Files section fits with no sideways scrolling; long names wrap.

**What the lines mean.** "This download link has expired or isn't valid…": the link is older than 10 minutes or was made for someone else; choose Download again. "This file's content is missing from storage. Tell an admin.": the row exists but the bucket has no object (wrong bucket variables, or files uploaded while the CRM was on local disk before step 2; those are gone after a redeploy).

### Google Sheets (unit 6.5)

Three uses of Google Sheets (done rules `docs/done/google-sheets.md` 1–3): **Send to Google Sheet** beside Download CSV on Organizations (and the bulk bar), Calls, Sales Analytics (both tables) and Forecast, and on Settings → Full export (a new Sheet in the person's own Drive; the audit log's Download CSV has none), **import from a Sheet link** on Organizations → Import, and a **live reporting Sheet** in social@properlypr.com's Drive with four tabs, refreshed every 15 minutes, that every approved admin and rep can edit. How it works: `docs/architecture.md`, "Google Sheets (unit 6.5)".

**1. Google Cloud (the user's step, rule 5).** In the Google Cloud project of the CRM's OAuth client, the same one sign-in uses:

1. **APIs & Services → Library → Google Sheets API → Enable**, and **Google Drive API → Enable** (the Drive API shares the live Sheet with the team). Without them, Send to Google Sheet and the live Sheet's job say "Google Sheets isn't switched on for the CRM yet (the Google Sheets API or the Google Drive API isn't enabled in its Google Cloud project)".
2. **Google Auth Platform → Data access (OAuth consent screen → Scopes) → Add or remove scopes**: add `https://www.googleapis.com/auth/drive.file` ("See, edit, create and delete only the specific Google Drive files you use with this app"), `https://www.googleapis.com/auth/spreadsheets.readonly` ("See all your Google Sheets spreadsheets", for the import) and `https://www.googleapis.com/auth/spreadsheets` ("See, edit, create and delete all your Google Sheets spreadsheets", asked only of social@properlypr.com). Save. The consent screen is Internal, so no Google verification is needed.
3. Nothing else changes: no new redirect URI (the trip comes back to `/api/auth/callback/google`), no new environment variable.

**2. Migration.** `drizzle/0068_google_sheets.sql` creates `google_sheets_connections` and `live_sheet` and adds `target` (default `zip`) and `sheet_url` to `data_exports`. Additive; no existing row changes.

**3. One new scheduled job.** `sheets.live_report` ("Refresh the live reporting Sheet"), every 15 minutes on the in-app timer. It does nothing until social@properlypr.com connects (step 4).

**4. Release day: social@properlypr.com connects the live Sheet, once.** Sign in to the CRM as social@properlypr.com (that address must be a CRM user's primary or extra sign-in email: Settings → Users → add it to someone, or approve the account), open **Settings → Live reporting Sheet**, press **Connect social@properlypr.com**, choose that account on Google's page and leave every box ticked. Then **Settings → Scheduled jobs → Run now** on "Refresh the live reporting Sheet" (or wait up to 15 minutes): the card shows **Open the live Sheet**, and every approved admin and rep finds it under "Shared with me" in Google Drive (no email is sent) and on Settings and Help.

**5. What to check (staging, then production):**

1. As a rep, **Settings → Google Sheets → Connect Google Sheets**, your own account. Back on Settings: "Google Sheets is connected…".
2. On Organizations, **Send to Google Sheet**: the result says how many rows and links to a new Sheet in your Drive named like the CSV, with the same columns and rows as **Download CSV** for the same filter; a do-not-call lead is not in it; a cell that starts with "=" shows as text. Same on Calls, Sales Analytics and Forecast, and from the bulk bar with a selection. As an admin with Google Sheets connected, **Settings → Full export → Send to Google Sheet**: one Sheet, one tab per table, times ending in "ET"; **Open the Sheet** on its line.
3. **Organizations → Import → Or paste a Google Sheet link**: a Sheet you can open previews like a CSV (pick another tab if it has several); Import creates the leads, all New, with the usual Review items. A Sheet you can't open says "Share the Sheet with <your address> or download it as CSV".
4. The live Sheet has the four tabs, each starting "Refreshed … US Eastern"; disable a test user on Settings → Users, Run now: their editor access is gone.
5. **Disconnect Google Sheets** (and Disconnect the live Sheet): the CRM forgets its token only; at myaccount.google.com/permissions the CRM is still listed and the shared mailbox and company calendar keep working. Nothing is revoked, by design.
6. On a phone: the two Settings cards, the Send to Google Sheet buttons and the import's Sheet box fit with no sideways scrolling.

### AI call scoring and coaching (unit 4.6)

When JustCall's transcript of a call arrives, the CRM asks the Claude API for a short summary, the objections heard and which of the call script's qualifying questions were asked, works out how much of the call the rep spoke, and shows it on that call to the call's rep and admins (a **Coaching** block on the lead's Calls panel), with per-rep averages in a **Coaching** group on Sales Analytics. It never changes the lead.

**1. Variable.** None new: it uses the same `ANTHROPIC_API_KEY` as the AI email drafts (unit 3.7b, step 1). Without it the job's summary on Settings → **Scheduled jobs** says "Off: call scoring isn't set up on this server (ANTHROPIC_API_KEY isn't set)." and calls with a transcript say coaching notes aren't set up. Since unit 3.37 it uses its own model, Claude Haiku 5.5 (`claude-haiku-5-5`), not the drafts' (see "AI models per feature (unit 3.37)").

**2. Migration.** `drizzle/0069_call_scores.sql` (numbered 0061 on the unit branch; renumbered 0069 at the batch-9 merge): one new empty table, `call_scores` (foreign key to `calls` `ON DELETE CASCADE`, to `leads` and `users` `ON DELETE SET NULL`; a unique index on `call_id`). No enum change, nothing else touched: safe in the pre-deploy step.

**3. In the background.** A new scheduled job, "Score calls for coaching from their transcripts" (`call_score.make`), about every 30 seconds on the in-app timer, at most three calls sent to Claude a run. It only picks up calls whose transcript arrived in the last 7 days, so the first run after the release does not send older calls (open question 882). What goes to Anthropic: that call's transcript, with written phone numbers and email addresses, the organization's name, and every contact's name, phone and email (all of the lead's contacts, unit 3.10) taken out, and the call script's questions and objection names. Nothing else about the lead.

**4. Check it on staging** (needs the real key and a real call with JustCall's AI report):

1. As an admin, Settings → **Scheduled jobs**: "Score calls for coaching from their transcripts" is listed.
2. As an admin, make sure Settings → **Call scripts** has a default first-call script with a few qualifying questions and objections.
3. As a rep, call a test lead you own through JustCall, tick two questions in the **Script** beside the dialer, and talk for a minute (ask one of the other questions out loud; have the other side raise the price).
4. When JustCall's transcript shows on the lead's Calls panel, within a minute the call shows **Coaching · N of M questions asked · You spoke …% of the time**. Open it: a short summary, "Price" under **Objections heard**, the questions with ticks and "You ticked it" beside the two you ticked, and "Scored … ET".
5. The lead's status, tasks, tags and timeline are as they were before the notes appeared.
6. As another rep, the call shows no Coaching block (if you can see the call at all). As an admin it reads "The rep spoke …".
7. **Sales Analytics** → the **Coaching** group (slide the table): Calls scored 1 for the rep, Questions asked, Talk share and Objections per call; the rep sees only their row and the team average. **Download CSV** has the four columns.
8. On your phone: the open Coaching block and the analytics table fit with no sideways page scrolling.

**What the lines mean.** "Not scored: the transcript is too short to score.": under 20 words; nothing was sent. "The last try to make coaching notes failed (…). The CRM tries again in a few minutes.": Anthropic was busy, slow or refused; up to three tries. "Coaching notes couldn't be made for this call: …": three tries failed; it isn't tried again (re-scoring isn't built).

### AI models per feature (unit 3.37)

Call scoring (unit 4.6) now asks Claude Haiku 5.5 (`claude-haiku-5-5`), a much cheaper model, instead of Claude Opus 5.5; the AI email drafts (the Email requested emails and nurture check-ins of 3.7b, the four meeting emails of 3.13, and "Draft with AI" of 5.2) stay on Claude Opus 5.5 (`claude-opus-5-5`). Nothing else changes: the prompts, what is taken out of a transcript, where the results are kept and what reps see are as before (apart from the AI draft's note, which now names the model that wrote it: "Drafted by Claude Opus 5.5 from …"), and there is no new screen or button. How it works: `docs/architecture.md`, "AI models (unit 3.37)".

**1. Variables (optional).** None is needed: without them the defaults above are used. To change a model without a code change, set on `crm-app`, per environment (`railway variables --set` or the Railway dashboard):

| Variable | Used by | Default |
| --- | --- | --- |
| `AI_MODEL_CALL_SCORING` | Call scoring (the `call_score.make` job) | `claude-haiku-5-5` |
| `AI_MODEL_DRAFTS` | Every AI email draft (the `ai_draft.make` job and Draft with AI) | `claude-opus-5-5` |

The value is an Anthropic model id exactly as in Anthropic's models list (for example `claude-sonnet-5-5`); an empty value means the default. Both features use the same `ANTHROPIC_API_KEY` (unit 3.7b, step 1); there is no second key. The app reads the variables when it starts, so the change takes effect with the redeploy Railway does when a variable changes. The CRM doesn't check the id: a misspelt one makes every request of that feature fail (Anthropic refuses it), shown as the usual failure notes ("Anthropic refused the request"); drafts asked for meanwhile start from the template and calls scored meanwhile fail for good after their three tries (re-scoring isn't built). So check Settings → **Scheduled jobs** and the first result after a change.

**2. Migration.** None.

**3. Check it on staging** (needs the real key and a real call with JustCall's AI report):

1. As an admin, Settings → **Scheduled jobs**: "Score calls for coaching from their transcripts" says it sends the transcript "to Claude Haiku 5.5 (the Claude API)", and "Draft follow-up emails from call transcripts" says it drafts "with Claude Opus 5.5 (the Claude API)". With a variable set, the description names that model instead (for example "Claude Sonnet 5.5").
2. Make a test call with a transcript (unit 4.6, step 4): its Coaching block appears as before. In the database, `call_scores.model` for that call is `claude-haiku-5-5` (Anthropic's answer names the model that scored it; `SELECT model FROM call_scores ORDER BY updated_at DESC LIMIT 1`).
3. An AI draft made after the release (unit 3.7b, step 4): its note on the step and in the compose panel reads "Drafted by Claude Opus 5.5 from the call on … ET: check every word before sending.", and `ai_email_drafts.model` is `claude-opus-5-5`, as before. **Draft with AI** (unit 5.2) says "Drafted by Claude Opus 5.5 from …" too.


## Known limits

- Click-to-call (unit 2.6) hands the number to JustCall (on a computer the dialer dock, since unit 3.33 always; on a phone the JustCall app); it can't tell whether the rep then dialled. "Call started by …" on the timeline means the CRM allowed the call and handed the number over; the call itself appears on the Calls panel when JustCall's webhook reports it. The phone deep link (`justcall://app/call?number=`) comes from JustCall's team on a public forum, not JustCall's developer docs, and wasn't tried on a real phone.
- Live updates sent by other instances while an instance is reconnecting to Postgres are missed by that instance's open screens; they catch up on their next change or refresh.
- JustCall's signature covers the secret, the URL, the event type and the timestamp, not the body. A delivery is accepted only with the right secret and within 5 minutes of its timestamp, and each `request_id` is processed once, but someone who captured a signed delivery's headers could reuse them with another body of the same type within those 5 minutes. Deliveries travel over HTTPS, so that needs the headers to leak first.
- The timestamp JustCall signs (`2024-03-21 17:08:22` in its docs) has no time zone; it is read as UTC. If real deliveries are all refused as stale, the log line shows by how many seconds, which reveals the zone; verify on staging with the first real delivery.
- JustCall's docs don't say whether a retried delivery gets a new timestamp. If it keeps the first one, retries later than 5 minutes after the first attempt (JustCall retries up to 5 times, 30–90 s apart) are refused as stale. Worth checking with one retry on staging (e.g. briefly unset `JUSTCALL_WEBHOOK_SECRET` so the first attempt gets 503).
- `justcall_webhook_events` keeps one row per delivery and nothing deletes them yet; a clean-up of old rows can come later.
- The **Recording** link on Calls is JustCall's own recording URL from the call event, opened in a new tab. Whether it plays for anyone with the link or asks for a JustCall login, and how long it stays valid, isn't documented; check one on staging. The CRM never downloads or stores recordings.
- AI-report transcripts are kept on the call with no clean-up yet (about 100 KB for an hour's call).
- Since unit 2.12 the CRM deletes the JustCall contact of a lead that becomes do not call, paused or trashed, and takes a lead that becomes do not call, paused, trashed, do not email or Email allowed No out of its Instantly campaigns (see "Leaving outreach automatically" above). Leads blocked **before** 2.12 was deployed stay where they are until an admin presses "Queue removals for existing blocked leads" once per environment; their record says so. Restoring a lead from Trash or clearing do not call doesn't export it again. A lead given another working email stays in its campaign with the old address (it isn't blocked).
- A removal runs after the response inside the app (`after()`), not in a separate worker: if the instance stops in the middle (a deploy), the removals it was holding stay "Being removed…" until the next removal anywhere runs or an admin presses "Queue removals for existing blocked leads" on Settings → Leaving outreach. That button always starts the runner and says how many removals were waiting; a removal that was in the middle of an attempt is taken again once its two-minute hold has passed, so press it again after two minutes if one is still waiting. Nothing raises a Review item for a removal that is only waiting: after a deploy, look at Settings → Leaving outreach for rows still "Being removed". Retry is only for failed removals. Waits between attempts happen in the instance's memory too.
- When a lead's JustCall contact is shared with another lead that isn't blocked (the export reuses a contact JustCall already has for the number, so duplicate organizations with one phone share it), the CRM only unlinks the blocked lead and keeps the contact; the record and the timeline say which organization still uses it.
- An address that unsubscribed stays refused for campaigns while any lead with it (Trash included) is do not email, and for good if Instantly reported the unsubscribe before any lead had it (the Review item counts, open or resolved). Clearing do not email on one lead doesn't lift it while another lead with the address is still marked, and the CRM has no way to lift an address-only unsubscribe; that would need a new admin action.
- What JustCall does with an update's empty `last_name` or `email`, and whether a contact created "for all agents" is one contact or one per agent, are not documented and were not tried against the real account (only read-only requests were); check them with the staging steps above. An update's note is **added** to the contact's notes (seen live, 2026-12-20); unit 2.4c sends one only when the contact's newest note says something else. That an update with no note leaves the notes alone, and the order JustCall lists notes in, are checked by step 3 above.
- Email from the CRM (unit 2.10) was built and tested against a fake Google only; the real permission screen, Gmail's answers and the copy in Sent are checked by the "Gmail send permission" staging steps above. The CRM keeps who, when, from, to, subject and Gmail's message and thread ids, not the message text (that is in hunza.k@properlypr.com's Sent folder since 2.15). Replies are read into the CRM since 5.4 ("Replies into the CRM (unit 5.4)" above). The shared sender (2.15) was likewise tested against the fake Google only; step 5 of "Shared sender (unit 2.15)" checks the real thing.
- If Gmail doesn't answer within 15 seconds, the CRM records nothing and tells the rep to check the Sent folder of hunza.k@properlypr.com before sending again (since 2.15): Gmail may still have sent it.
- An address that unsubscribed from Instantly (see the limit above) is also refused for single emails from the CRM, the same way, until address-level suppression is decided.
- Replies from Instantly (unit 2.9) were built and tested against a fake Instantly only, from Instantly's API docs; the staging steps above check the real thing (what Instantly lists for a conversation, the reply landing in the same thread from the campaign mailbox). If Instantly doesn't confirm a reply (timeout, 5xx, or its "send outcome unknown" answer) the CRM records nothing and tells the rep to check Unibox before sending again: it may have gone out. Replies received before 2.9 was deployed show only after "Check Instantly" on the record.
- Replies into the CRM (unit 5.4) were built and tested against a fake Gmail only (from Gmail's API reference); step 4 of "Replies into the CRM (unit 5.4)" checks the real thing. The timer runs inside the app process: Railway's always-on `crm-app` reads the inbox every minute. On the Vercel test site (serverless) `instrumentation.ts` still starts the timer in each Node function instance, so while an instance is warm it may poll now and then; that is unreliable, not a schedule (and the job's claim keeps two runs from overlapping). To keep the Vercel site from reading a connected mailbox at all, set `DISABLE_SCHEDULED_JOBS=1` in its environment variables (not checked on Vercel). After an outage of more than about a week (Gmail's history ids no longer valid) only the last two days are read (at most 200 messages); older replies stay in Gmail only.
- Meetings (unit 5.6) were built and tested against a fake Google Calendar only (from the Calendar API v3 reference); step 4 of "Meetings (unit 5.6)" checks the real thing: the consent screen with both calendar scopes, the free/busy times, the Meet link, Google's invite, update and cancellation emails, and a move or delete in Google Calendar read back. Changes made in Google Calendar are read by polling every 2 minutes (no webhooks), so they show within a few minutes, not at once.
