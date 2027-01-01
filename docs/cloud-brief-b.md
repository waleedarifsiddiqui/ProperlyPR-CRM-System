# Cloud brief B

Read by cloud worker B (scheduled task "ProperlyPR CRM cloud worker B (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.27** is assigned: every open lead has a dated next step — Interested and Gatekeeper (Not connected) create a default task. Base: `staging` at or after `231aa09`, which contains Run 2's shared obligation rule (commit "Merge unit/run2"); pull first and use the head you get, and check `src/server/obligation.ts` exists before you start (if it doesn't, stop and report that staging is behind). Branch `unit/3.27`. Open questions numbered from **330**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what works. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/next-step-always.md` (all five rules) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Also binding: `docs/done/second-walkthrough-runs.md` (the shared rule from Run 2: the new tasks must be picked up by `src/server/obligation.ts` as the lead's obligation and give the lead a state, so Today, the lists, the bell and the record all agree), `docs/done/eastern-times.md` (due times in US Eastern; the "default follow-up slot" and "the other default slot" are the two times on Settings → Follow-up times, see `follow-up-times.tsx` and `src/lib/follow-up.ts`), `docs/done/follow-up.md` rule 5 and rule 3 (Interested stops the running track). The R rules win over older rules where they clash.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".


## Read first

- `src/lib/follow-up.ts` (`decideOutcome`, the tracks, the default slots, `stepNote`), `src/server/follow-up.ts` (how an outcome starts/stops a track and writes tasks inside the status transaction), `src/server/tasks.ts` (tasks, `cancelOutreachTasksInTx`, what Do not call / Trash cancel), `src/server/obligation.ts` and `src/lib/obligation.ts` (Run 2: which open tasks count, the kinds and states — add a kind for these tasks or map them to an existing one and say which), `src/server/meetings.ts` (booking a meeting: it must complete the Interested task), `src/components/leads/lead-tasks.tsx`, `src/components/today/*`, `src/components/shell/notification-bell.tsx` (3.26 made the bell act on steps: reuse), `src/server/reschedule` / 3.21's reschedule path (grep `followUpStepMovedInTx`).
- `docs/architecture.md`: grep "Lead obligation and state (Run 2", "Follow-up system", "decideOutcome", "Reschedule (unit 3.21)", "Small fixes (unit 3.26)". Never read it whole. `docs/known-limits.md`, `docs/decisions.md` (grep "3.27", "default Call back").
- Staging is moving while you work: 3.19a (company calendar), 3.25 (call outcome prompt in the dock), 3.17 (bulk bar), 3.31 (user emails), 3.3 (assignment), 3.5 (comments), 3.4a (duplicates) may merge during your run. None of them changes `decideOutcome`. Before you push, merge `origin/staging` into your branch and resolve.

## What to build

1. **Interested** (rule 1): in the same transaction that records the outcome and stops the running track, create one task "Interested: next step" on the lead, type a call (so the Call icon and the call-step choices from 3.26 apply), due the next business day (Mon–Fri, ET) at the default follow-up slot, owned by the rep who logged it (or the lead's rep if an admin logged it for them — say which and why). Booking a meeting (unit 5.6 / 3.19a path) or logging any outcome on the lead completes it ("completed by: meeting booked" / "completed by: outcome <status>"), as a step would be. Repeating Interested does not create a second one while one is open.
2. **Gatekeeper / Not connected** (rule 2): one task "Try again: reach the decision maker", type a call, due Day 2 (two business days, ET) at the other default slot; no track is started. Wrong number stays as it is (Review item). Repeating Not connected while the task is open moves nothing and creates nothing (say what the toast says).
3. Rule 3: Closed for now and Nurture untouched. Rule 4: the tasks show on Today, the bell and the record like steps; Reschedule (3.21) works on them; Complete works; Do not call, Trash and Interested → Meeting booked cancel them like other open tasks (`cancelOutreachTasksInTx` or the equivalent). Run 2's obligation picks them up so the lead's state is "In follow-up" (or the state you choose: say which) and they appear once in Today's sections.
4. Timeline rows and the 3.26 toast: "Interested logged for Acme. Next: Interested: next step, Tue 10:00 AM ET" (use the existing next-step toast).
5. No migration unless you need a task type value; if you do, number it after the highest on `origin/staging` when you push (the orchestrator renumbers at merge if needed). Update `docs/architecture.md` (a "Default next steps (unit 3.27)" section under Follow-up) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand (test routes, seed, Playwright clock if you need a fixed day): log Interested on a Friday afternoon ET → task due Monday at the default slot, shown on Today (after advancing the clock) and the bell, state In follow-up; book a meeting → task completed; log Not connected → Day 2 task, no track; Do not call → task cancelled; Reschedule the Interested task; a rep and an admin; the record at 390px.

## Out of scope

Changing the tracks or the default slots; Run 3's R04/R05 work (invites after the meeting starts; blocked email rows; Email requested asking for a missing address); the calendar (3.19a); the dock prompt (3.25).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
