# Cloud brief C

Read by cloud worker C (scheduled task "ProperlyPR CRM cloud worker C (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.15** is assigned: every time the CRM shows or reads is US Eastern; the typed-time bug. Base: `staging` at or after `41d6201` (pull first; use the head you get). Branch `unit/3.15`. Open questions numbered from **210**. Your previous run built 3.22 (PR #3, not yet merged); don't touch it.

## Done rules

`docs/done/eastern-times.md` (rules 1–4 **as amended by its "Governed by the second walkthrough" section**: Eastern only, the per-user time zone setting of rule 1 is withdrawn, no Settings control; rule 2 stands) and `docs/done/all-features.md` (rule 4 waived below; rule 6 does not apply yet). The shared rule from `docs/done/second-walkthrough-runs.md`: "every time shown to a rep is US Eastern; the device's time zone never changes what a list contains"; check R08-B there (a typed time is Eastern).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

`src/lib/time.ts` (EASTERN, KARACHI, zoneParts, formatTimeIn, easternInstant and the rest), `src/components/time/` (use-now.ts has a viewer-zone hook, two-zone.tsx, agreed-preview.tsx), `src/lib/lead-work.ts` (the Callback "Agreed time (ET)" parsing: this is the bug Hunza hit, a typed 2:30pm saved as PKT), every file that mentions KARACHI or Asia/Karachi: src/components/meetings/lead-meetings.tsx src/components/meetings/meeting-parts.tsx src/components/settings/follow-up-times.tsx src/components/time/two-zone.tsx src/components/time/use-now.ts src/db/schema.ts src/lib/lead-zone.ts src/lib/meetings.ts src/lib/nurture.ts src/lib/sales-inbox.ts src/lib/task-summary.ts src/lib/tasks.ts src/lib/time.ts . Where lists are built from "today" or "now": `src/server/today-work.ts` if present, `src/server/task-summary.ts`, `src/server/nurture.ts`, `src/server/meetings.ts`, the Calls list filters (`src/components/calls/calls-list.tsx`). `docs/architecture.md`: grep "Eastern", "time zone", "PKT", "viewer zone". Match the existing app exactly (dark theme, phone first).

## What to build

Rule 1 as amended: every date and time shown anywhere is formatted in US Eastern; the viewer's device zone is never used for display or for deciding what a list contains (Today, Due today, overdue, the bell, Nurture check-ins, Meetings, Calls day filters). Remove or neutralise the viewer-zone plumbing (the hook may stay but must answer Eastern). The lead's own local time stays shown next to a due time where it is shown today (reps call across US zones); the 15-second clocks format in Eastern. Nothing is shown in PKT. Rule 2: every time a person types or picks (Callback agreed time, task due time, meeting time, any date-time input) is read as Eastern on the server, never the browser's or the server's zone, and the field's label says "(ET)" or "US Eastern". Audit every `<input type="time">`/`datetime-local`/date+time pair and every server parser that turns typed text into an instant. Existing saved instants do not change. Rule 3: follow-up day counting unchanged.

## Out of scope

JustCall's and Google Calendar's own zones. The status controls, Today's layout, the slide-over's header (Run 4, another worker, is changing `lead-record-parts.tsx`, `lead-slide-over.tsx`, `today-view.tsx`, `workspace-provider.tsx`, `use-lead-actions.ts`): if a time format in those files must change, change only the formatting call, nothing else. Unit 3.21 (another worker) is adding a Reschedule control in `reschedule-task.tsx`/`reschedule.ts`; don't create those files.

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
