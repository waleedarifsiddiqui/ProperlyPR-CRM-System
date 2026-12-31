# Cloud brief D

Read by cloud worker D (scheduled task "ProperlyPR CRM cloud worker D (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.21** is assigned: a rep can move a follow-up step. Base: `staging` at or after `14210ca` (pull first). Branch `unit/3.21`. Open questions numbered from **200**.

## Done rules

`docs/done/reschedule-step.md` and `docs/done/all-features.md` (rule 4 waived below; rule 6 does not apply yet). Times a person types are US Eastern (`docs/done/eastern-times.md` rule 2 and its note).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

The follow-up engine: `src/lib/follow-up.ts` (TRACK_STEPS, stepDueAt, DEFAULT_FOLLOW_UP_TIMES), `src/server/follow-up.ts` (startTrack, advance, the step tasks), `src/server/tasks.ts` and `src/lib/tasks.ts` (tasks, due times, completion), the bell job in `src/server/notification-jobs.ts` (step due reminders), the panels: `src/components/leads/lead-follow-up.tsx`, `lead-tasks.tsx`, `src/components/today/today-tasks.tsx`, `src/components/shell/notification-bell.tsx`. `docs/architecture.md`: grep "Follow-up", "3.7a", "tasks", "step due". Match the existing app exactly (dark theme, phone first).

## What to build

Rule 1: a **Reschedule** control on every open step and task (Today rows, the bell rows, the record and slide-over's Follow-up and Tasks panels): pick a day and a time in US Eastern, one tap to save; the due time changes; a timeline row says who moved it from when to when; the bell's due reminder follows the new time. Rule 2: steps after a moved step are counted from the new date, keeping their spacing (Day 3 moved two days later moves Day 6 two days later); the track's end is unchanged. Rule 3: no deleting steps, no skipping, no changing the sequence or the default times. Server action with the lead's permissions (a rep can move only steps on leads they can see).

## Out of scope

Everything else; in particular don't touch the status controls, Today's layout or the slide-over's header (another worker's Run 4 is changing `lead-record-parts.tsx`, `lead-slide-over.tsx`, `today-view.tsx`, `workspace-provider.tsx`, `use-lead-actions.ts`). Add your control inside the existing task/step row components only.

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
