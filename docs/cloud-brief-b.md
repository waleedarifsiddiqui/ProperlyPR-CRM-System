# Cloud brief B

Read by cloud worker B (scheduled task "ProperlyPR CRM cloud worker B (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.25** is assigned: log the outcome when a CRM call ends — outcome buttons in the dialer dock, JustCall's disposition wins if it arrives first. Base: `staging` at or after `4ccd876` (pull first; use the head you get). Branch `unit/3.25`. Open questions numbered from **250**.

Your run instructions were written when cloud runs could review; they can't (see "Cloud sandbox notes"). Where they say to run the review gate or open a normal PR, this brief wins.

## Done rules

`docs/done/call-outcome-prompt.md` (all rules) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Rule 1's "does exactly what the status box does" means: reuse Run 4's outcome buttons (`src/components/leads/outcome-buttons.tsx`) and the existing status action; add no second outcome-logging path. Rule 2's "already counted" rule is the engine's existing guard in `src/server/leads.ts` / `src/server/follow-up.ts` — find it and use it, don't re-implement it.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- The dock: `src/components/dock/*` (unit 2.14, `docs/architecture.md` "Always-on dock (unit 2.14)"), `src/lib/dock.ts`, `src/components/leads/click-to-call.tsx` (how a CRM call is started and how the dock learns it ended: grep `src/server` and `src/app/api/justcall` for `call.completed`, "disposition", `callEnded`), `src/components/leads/outcome-buttons.tsx` and `src/lib/today-work.ts` (Run 4: the buttons, which outcomes ask for a time), `src/server/leads.ts` `changeStatusAs`, the JustCall webhook handler and its disposition → status mapping, `src/components/calls/lead-calls-panel.tsx` (the lead's timeline rows for calls).
- `docs/architecture.md`: grep "Always-on dock", "disposition", "outcome buttons", "already counted", "Click to call". Never read it whole. `docs/known-limits.md`.

## What to build

1. When the dock learns that a call made from the CRM has ended, it shows the lead's name, the outcome buttons (No answer, Voicemail, Callback requested [time], Email requested, Meeting booked [time], Not interested, Nurture, Do not call), a one-line note box and Skip; choosing one logs the outcome through the existing status path and closes the prompt.
2. If JustCall's disposition for that call lands first, the prompt closes and shows the disposition's result; if the rep answers first, a later disposition for the same call logs nothing more (existing guard).
3. The prompt lives in the dock (never a modal); Skip or the next call dismisses it; a skipped call shows on the lead's timeline as a call with no outcome and a "Log outcome" link that opens the same buttons.
4. Phone width: fits, no sideways scroll. Update `docs/architecture.md` (a "Call outcome prompt (unit 3.25)" section) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand with the fake JustCall (test routes: start a call, post the webhook that ends it, with and without a disposition) on desktop and phone widths.

## Out of scope

Inbound calls (3.9); calls made inside JustCall's app; the status engine's rules (`src/lib/follow-up.ts`, `src/server/follow-up.ts`, `src/lib/statuses.ts`, the status path in `src/server/leads.ts`: Run 2 is rewriting them locally; only call them); time parsing (3.15, cloud C); contact-stop logic (3.30, cloud D).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **There is no review in the cloud.** The worker has no Agent tool, and the auto-mode classifier refuses `claude -p --agent review-gate` (two runs were blocked on it). Do not attempt either. Instead, when the gate passes and you have checked the unit by hand: commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch and fixes or merges from there. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
