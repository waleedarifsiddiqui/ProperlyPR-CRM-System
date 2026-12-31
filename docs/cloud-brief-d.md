# Cloud brief D

Read by cloud worker D (scheduled task "ProperlyPR CRM cloud worker D (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.30 (Run 1, R06)** is assigned: a contact stop is authoritative everywhere. Base: `staging` at or after `3960072` (pull first; use the head you get; it includes Run 4's outcome buttons, Today sections and slide-over-only work). Branch `unit/3.30`. Open questions numbered from **230**. Your previous run built 3.21 (PR #4, being merged now); don't touch it.

## Done rules

`docs/done/second-walkthrough-runs.md`: **Shared instructions**, **Run 1 → R06** (with its checks R06-A to R06-D) and the orchestrator's section "How these runs are built here". **R03 is not yours**: it is built in Run 2 by another worker (the shared obligation rule and first-call definition); build R06 only, and where R06 needs "no open obligation" or "first call" read it from whatever Run 2 lands or, if it has not landed when you start, from the existing code with a note in your report. The R rules win over older rules (user: "pick the new R numbered rules over the old ones"). Also `docs/done/dnc-undo.md` is **withdrawn** (R06: no rep self-clear of a stop), `docs/done/all-features.md` rules 2 and 5 (DNC blocks SMS, email, calls, JustCall export; rule 4 waived below; rule 6 n/a), and the Deferred table.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

Contact stops today: `src/server/do-not-call.ts`, `src/lib/do-not-call*.ts`, `src/components/do-not-call/`, "do not email"/unsubscribe: grep `doNotEmail`, `unsubscribed`, `OUTREACH_BLOCK` in `src/lib/outreach.ts`, `src/server/outreach-removals.ts`; the dispatch paths: `src/server/email.ts`, `src/server/sms.ts`, `src/server/click-to-call.ts`, `src/server/justcall-export.ts`, `src/server/sales-dialer.ts`, the step jobs in `src/server/follow-up.ts` and `src/server/notification-jobs.ts`; the lists: `src/server/today-work.ts` (Run 4), `src/server/nurture.ts`, `src/server/task-summary.ts`, `src/server/sales-inbox*.ts`, `src/lib/lead-query.ts`; the status controls: `src/components/leads/outcome-buttons.tsx` (Run 4; Do not call is one of its outcomes with a confirm), `lead-record-parts.tsx`. `docs/architecture.md`: grep "Do Not Call", "do not email", "unsubscribe", "outreach block". Match the existing app exactly (dark theme, phone first).

## What to build

R06 as written in the rules file: a stopped contact (Do not call, do not email/unsubscribed, any contact stop) is authoritative for **actions** (Call, Email, SMS, Add to Sales Dialer, Export to JustCall are refused server-side and hidden or disabled with the reason), **lists** (out of every actionable queue: Today's sections, Due today, Overdue, Nurture check-ins, Sales inbox, first calls; still visible on the record, in Do Not Call and in history) and **dispatch** (no step job, reminder or automation contacts them; a running track stops with a "Contact stopped" reason). One "Contact stopped: <reason>" state with the reason and who/when; no duplicate stop controls (one place to stop a contact on the record and slide-over, not several buttons doing the same thing); the nurture suggestion moves to history, not an active prompt. No rep can clear a stop; an admin can, with a timeline row. Checks R06-A to R06-D: build each, prove by reading the path and by a hand run where you can.

## Out of scope

R03 and the shared obligation rule (Run 2, another worker, in `today-work.ts` and a new obligation module: don't create one). Run 3 (R04/R05). Eastern formatting (3.15). Don't edit `docs/done/*.md` or `docs/roadmap.md`.

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
