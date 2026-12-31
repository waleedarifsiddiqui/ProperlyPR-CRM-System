# Cloud brief C

Read by cloud worker C (scheduled task "ProperlyPR CRM cloud worker C (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.31** is assigned: one person, several sign-in emails (Hunza Khan keeps both `hunza@properlypr.com` and `hunza.k@properlypr.com` on one user). Base: `staging` at or after `4a3f5d3` (pull first; use the head you get). Branch `unit/3.31`. Open questions numbered from **260**.

Your run instructions were written when cloud runs could review; they can't (see "Cloud sandbox notes"). Where they say to run the review gate or open a normal PR, this brief wins.

## Done rules

`docs/done/user-emails.md` (all rules; rule 2 is the orchestrator's flagged reading, build it as written) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Standing decisions: "each person's JustCall login email must equal their CRM sign-in email" (now: any of the person's emails); the shared sender stays hunza.k@properlypr.com (`docs/done/sender-identity.md`, `shared-sender.md`); only @properlypr.com Google accounts sign in.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/db/schema.ts`: the `users` table and EVERY column that references `users.id` (assigned rep, created/updated/run-by, task owner, meeting owner, notifications, approvals, settings `updated_by_id`, `scheduled_jobs.last_run_by_id`, …). Grep `references(() => users.id`. The merge in rule 1 must move all of them.
- `src/server/auth-config.ts` (Auth.js v5 Google: how a Google email becomes a CRM user; approval states), `src/server/users.ts` or wherever `users-manager.tsx` saves (grep `src/app/actions` for users), `src/components/settings/users-manager.tsx` and `src/app/(app)/settings/users` (the Team page), `src/lib/mailbox.ts`, `src/server/gmail-connect.ts`, `src/lib/shared-sender.ts` (the shared-sender grant is matched by email), JustCall agent matching (grep `src/server` and `src/lib/sales-dialer.ts` for `agentEmails`, `agent_email`, `email ===`), `src/server/call-review.ts`, `src/server/campaign-import.ts`, `src/server/do-not-call.ts`, `src/server/email-replies.ts` (each matches a person by email today), `src/db/seed-data.ts`.
- `docs/architecture.md`: grep "## Authorization", "Sign-in (unit 1.2)", "Shared sender (unit 2.15)", "JustCall agents", "Team". Never read it whole. `docs/decisions.md`: grep "Hunza keeps both emails".

## What to build

1. A person can have more than one sign-in email: a `user_emails` table (or equivalent) with the email unique across the whole CRM, each row pointing at one user; `users.email` stays the primary address shown in the UI and used for outgoing mail. Sign-in with any of a person's emails lands on that user. Migration: next free number after the highest in `drizzle/` on your base (staging has 0041; take 0042), and the snapshot/journal with it.
2. Every place that matches a person by email accepts any of the person's emails (rule 2's list, plus whatever your grep finds). One helper (e.g. `findUserByAnyEmail`) used everywhere, not six copies.
3. Team page (admin only): see a person's emails, add an extra @properlypr.com email, remove one (never the primary; never the last). If the email being added already belongs to another user row, offer **Merge that account into this one** with a clear confirmation: it moves everything that row owns (every FK from step "Read first") to this user, keeps this user's role/status, records a timeline/audit entry, and deletes the empty row. Prefer this admin action over a migration that moves production rows by itself; the orchestrator will merge Hunza's two rows on production through the Team page after release. Do not hard-code Hunza's addresses in code; the seed may give the Hunza seed user a second email.
4. Phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (an "Extra sign-in emails (unit 3.31)" section under Authorization) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand with the auth stub (`E2E_AUTH_STUB=1`, see `playwright.config.ts` and `tests/e2e/helpers/auth.ts` for how a sign-in is faked): sign in with a second email and land on the same user; add/remove an email on Team as admin; the merge of two seeded users, then confirm the merged user owns both sets of leads/tasks and the old row is gone.

## Out of scope

Changing who may sign in (rule 1 of all-features.md stands); the status engine (`src/lib/follow-up.ts`, `src/server/follow-up.ts`, `src/lib/statuses.ts`, status path in `src/server/leads.ts`: Run 2 rewrites them locally); time formatting (3.15); the dock (3.25, cloud B); bulk selection (3.17, cloud A); contact stop (3.30, cloud D); the email sender's display name and signature (3.23).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **There is no review in the cloud.** The worker has no Agent tool, and the auto-mode classifier refuses `claude -p --agent review-gate` (two runs were blocked on it). Do not attempt either. Instead, when the gate passes and you have checked the unit by hand: commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch and fixes or merges from there. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
