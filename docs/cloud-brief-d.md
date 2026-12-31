# Cloud brief D

Read by cloud worker D (scheduled task "ProperlyPR CRM cloud worker D (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.19a** is assigned: the company meetings calendar — one Google Calendar (Hunza's) connected by an admin on Settings; every meeting the CRM books goes on it with Hunza as organizer; reps connect nothing. This is `docs/done/company-calendar.md` rules **1, 3 and 4** only. Rule 2 (Meeting booked chosen as a status creates the meeting) and the R04 additions are **not** in this unit: they depend on Run 2's shared obligation rule, which is being built locally, and will be unit 3.19b / Run 3. Base: `staging` at or after `e31f863` (pull first; use the head you get). Branch `unit/3.19a`. Open questions numbered from **270**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what works. Where they say to open a normal PR without a review, this brief wins.

## Done rules

`docs/done/company-calendar.md` rules 1, 3, 4 and 5 (rule 2 and the "Governed by the second walkthrough" R04 block are out of scope here, see Status) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Where `docs/done/meetings.md` (unit 5.6) differs, company-calendar.md wins. Standing decision: "every meeting goes to hunza it is on his calendar now, the reps have nothing to do with it" (the rep is not a guest and gets no invite; the CRM still shows the meeting to the rep on the lead, Today and Meetings).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/server/calendar-connect.ts`, `src/server/calendar-connect-route.ts`, `src/server/google-calendar.ts`, `src/server/fake-google-calendar.ts` (the e2e fake), `src/server/meetings.ts` (booking, free slots, reschedule, cancel), `src/server/meetings-sync.ts` (reads changes back by the scheduled job), `src/server/meeting-views.ts`, `src/components/settings/calendar-connection.tsx` (today: each rep connects their own), `src/components/meetings/*`, the calendar token storage in `src/db/schema.ts` (grep `calendar`), `src/lib/shared-sender.ts` and `src/server/gmail-connect.ts` (unit 2.15 did the same "one shared grant" shape for Gmail: copy its pattern, including encrypted token storage and the admin-only connect/disconnect).
- `docs/architecture.md`: grep "Meetings (unit 5.6)", "Shared sender (unit 2.15)", "scheduled job", "meetings.sync". Never read it whole. `docs/known-limits.md`, `docs/deployment.md` (the release-day section pattern).
- Note: unit 3.15 (Eastern times, under local review, may land on staging while you work) changes `src/components/meetings/*` and `src/lib/meetings.ts` formatting. Before you push, merge `origin/staging` into your branch and resolve.

## What to build

1. **One company calendar.** Settings (admin only) gets a "Company meetings calendar" card: connect one Google account's Calendar (the shared-grant pattern of 2.15), show which account and when, disconnect. Reps see no calendar card and no "connect your calendar" prompts anywhere. If the existing per-user calendar token table can hold the single company grant, reuse it with a clear marker; otherwise add a company table. Migration if needed: next free number after the highest in `drizzle/` on your base (staging has 0042; take 0043).
2. **Booking** from the lead ("Book a meeting") uses the company calendar's free/busy for slots and creates the event on the company calendar with its account as organizer; guests = the lead's email plus any typed guest; the rep is not a guest and gets no invite. The booking still records which rep booked it (`booked_by`) so Today, Meetings and the record show it to that rep as today.
3. **Sync, reschedule, cancel, outcome** (meetings.md rule 3–4) work against the company calendar: the sync job reads the company calendar; a move or cancellation made in Google Calendar still asks the lead's rep what to log.
4. **Release behaviour.** Already-connected rep calendars are disconnected on release (migration or startup step, your call, say which) with a Settings note for admins; meetings already booked on rep calendars stay as records and their events are left untouched, flagged as "no longer synced" (known limit). `docs/deployment.md` gets a release-day section: the admin connects Hunza's account once; what to check.
5. Phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (a "Company calendar (unit 3.19a)" section under Meetings) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand with the fake Google Calendar (test routes): admin connects the company calendar; a rep books a meeting from a lead and sees it on the record, Today and Meetings; the created event's organizer is the company account and the rep is not a guest; a rep's Settings has no calendar card; reschedule and cancel from the CRM update the fake's event.

## Out of scope

Rule 2 of company-calendar.md and R04 (unit 3.19b / Run 3, after Run 2); the status engine (`src/lib/follow-up.ts`, `src/server/follow-up.ts`, `src/lib/statuses.ts`, the status path in `src/server/leads.ts`: only call them); time formatting (3.15); the dock (3.25, cloud B); bulk selection (3.17, cloud A); sign-in emails (3.31, cloud C).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
