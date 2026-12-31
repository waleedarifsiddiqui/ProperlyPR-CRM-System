# Cloud brief B

Read by cloud worker B (scheduled task "ProperlyPR CRM cloud worker B (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.26** is assigned: small fixes that make a rep's day easier — rules **1, 3, 4, 5 and 6** of `docs/done/sales-small-fixes.md`. Rule 2 (Email requested asks for a missing address) and its R05 extension are **not** in this unit; they belong to Run 3 (unit 3.19b), after Run 2's shared obligation rule lands. Base: `staging` at or after `e11ea74` (pull first; use the head you get). Branch `unit/3.26`. Open questions numbered from **280**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what works. Where they say to open a normal PR without a review, this brief wins.

## Done rules

`docs/done/sales-small-fixes.md` rules 1, 3, 4, 5, 6 and 7 (rule 2 and the R05 block are out of scope here) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Standing decisions: "yes dnc should also block calls and export to justcall" (rule 5's Call icon is hidden for do-not-call leads and R06's stopped contacts: use `src/server/contact-stop.ts` / the lead's `doNotCall` + stop state, never a second rule); "each person's JustCall login email must equal their CRM sign-in email" (unchanged).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- Rule 1: how a call step is completed today — `src/components/today/today-tasks.tsx`, `src/components/leads/lead-tasks.tsx`, `src/components/shell/notification-bell.tsx`, `src/app/actions/tasks.ts`, `src/server/tasks.ts` (`completeTask`), and where completing a call step logs a silent No answer (grep `src/server/follow-up.ts` around "complete" / "no_answer"). Reuse Run 4's `src/components/leads/outcome-buttons.tsx` for "They answered → log outcome" (it IS the status box); "No answer" calls the existing status action (`changeStatusAs` path via `src/app/actions/leads.ts`). Do not change the engine's rules in `src/lib/follow-up.ts` / `src/server/follow-up.ts` (Run 2 is rewriting them locally): if completing a call step must stop meaning "silent No answer", make the UI offer the two choices and have plain Complete apply only to hand-made tasks; say in the PR exactly what server behaviour you touched, if any.
- Rule 3: `src/components/leads/use-lead-actions.ts` (the toast after an outcome), `src/lib/today-work.ts` (`describeTodayDue`), the follow-up view (`src/lib/follow-up-view.ts`) for the next step's day/time; times are US Eastern (unit 3.15 just landed: `formatEastern*` in `src/lib/time.ts`; never PKT).
- Rule 4: `notification-bell.tsx` rows; `src/components/leads/click-to-call.tsx` (Call), the step Email button (`src/components/email/email-button.tsx` — note unit 3.23 changes it and may land while you work; merge `origin/staging` before you push).
- Rule 5: list rows `src/components/leads/smart-table.tsx` (unit 3.17, cloud A, is changing its bulk bar in parallel — keep your change to the row's cells and merge before pushing), board cards `src/components/leads/pipeline-board.tsx`, `src/components/nurture/nurture-list.tsx`, `src/components/calls/calls-list.tsx`, Today's lines (`today-view.tsx`, `today-tasks.tsx`). One small `CallIcon`/`CallButton` variant reused everywhere; hidden when do-not-call/stopped or no phone.
- Rule 6: `email-button.tsx` (~68), `src/lib/follow-up.ts` (~248, the step note's "template" wording — text only), the AI-draft state (`src/server/ai-draft-follow-up.ts` exposes whether a draft is ready; grep `draftState` / "AI draft"), Today, the bell, Emails due (`src/components/sales-inbox/emails-due.tsx`), the record.
- `docs/architecture.md`: grep "Today and the bell", "outcome buttons", "Draft with AI", "Always-on dock", "Click to call", "Eastern only (unit 3.15)". Never read it whole. `docs/known-limits.md`.

## What to build

1. Rule 1: a call step's row (Today, bell, record) offers "No answer" and "They answered → log outcome" instead of a bare Complete; "No answer" logs the outcome through the existing status action (one timeline row, the track moves on as it does for a No answer today); "They answered" opens the outcome buttons for that lead. Hand-made tasks keep Complete.
2. Rule 3: after an outcome the toast reads like "No answer logged. Next: Day 3 call, Fri 3 PM ET" with an "Open step" action (opens the lead's follow-up panel); success toasts carry no warning tone or wording. Existing Undo stays where it exists.
3. Rule 4: each bell row has Call (click-to-call), Email where the step is an email, and the rule-1 choices / Complete, like Today's rows.
4. Rule 5: a Call icon on list rows, board cards, Nurture rows, Calls rows and Today's lines, using the number already shown; hidden when do-not-call/stopped or no phone.
5. Rule 6: one label "Write email" for a step's email button on Today, the bell, Emails due and the record; an "AI draft ready" chip when the draft exists; the step note no longer says "template" once a draft replaced it.
6. Rule 7: each rule checked on phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (a "Small fixes for reps (unit 3.26)" section) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand with the fakes (test routes): a call step → No answer from Today and from the bell (one timeline row each, next step shown in the toast); They answered → outcome buttons; Call icon present/absent per lead state on each list; "Write email" + "AI draft ready" chip where a draft exists (the fake Anthropic answers drafts).

## Out of scope

Rule 2 / R05 (Run 3); the dock's own call-outcome prompt (unit 3.25, under local review); the status engine's rules; bulk selection (3.17, cloud A); sign-in emails (3.31, cloud C); the company calendar (3.19a, cloud D); the email sender's name and signature (3.23).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
