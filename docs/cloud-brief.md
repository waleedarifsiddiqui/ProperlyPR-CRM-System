# Cloud brief

Read by cloud worker A (scheduled task "ProperlyPR CRM cloud worker (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.3** is assigned: lead assignment rules (round-robin among active reps on import, hand-add, N8N and the campaign import; an admin "Assign unassigned leads" button; the rotation on Settings). Base: `staging` at or after `171e0d3` (pull first; use the head you get). Branch `unit/3.3`. Open questions numbered from **290**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/lead-assignment.md` (all six rules) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Also binding: `docs/done/eastern-times.md` (every time shown is US Eastern; use the helpers in `src/lib/time.ts`, never PKT) and the standing decision "yes dnc should also block calls and export to justcall" (rule 4: do-not-call, paused and Trash leads are skipped and left unassigned).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".


## Read first

- `src/server/leads.ts` (`writeLeadChange`, `applyLeadChangeInTx`, how `assignedRepId` is set today and the `lead_assigned` history row), `src/server/imports.ts` (CSV rows and their "Assigned rep" column), `src/server/n8n.ts`, `src/server/campaign-import.ts`, the hand-add path (`src/app/actions/organizations.ts` or wherever `createOrganization` lives: grep), `src/server/notifications.ts` (kind `lead_assigned`, 3.2a), `src/server/company-settings.ts` and `src/components/settings/*.tsx` (how admin-only Settings cards are built; `users-manager.tsx` for the user list), `src/db/schema.ts` (`users`, `leads`, `leadStatusHistory`, `companySettings`).
- `docs/architecture.md`: grep "assign", "lead_assigned", "Settings", "imports", "N8N", "campaign import", "migration". Never read it whole. `docs/known-limits.md`, `docs/decisions.md` (grep "3.3").
- Staging is moving while you work: units 3.23 (Settings signature card, migration 0043), 3.31 (user emails, Team page, migration 0044), Run 2 (`unit/run2`: lead states and a shared obligation rule in `src/server/leads.ts`, `lead-summary.ts`, `smart-table.tsx`) and 3.17 (bulk bar in `smart-table.tsx`) will merge during your run. Keep your changes to the assignment paths and the Settings rotation card; put the admin button in the Organizations list header, not inside the bulk bar. Before you push, merge `origin/staging` into your branch and resolve.

## What to build

1. A rotation: which users are in it (admins, pending and removed users out by default; an admin can add or remove anyone), and for each the instant they last received a lead from the rules. Schema: a small table or columns on `users`, your call; migration numbered after the highest on `origin/staging` when you push (the orchestrator renumbers again at merge if needed).
2. `assignByRules(tx, leadId, actor)` (one place): picks the active rep who received a lead longest ago (ties: fewest leads in the last 30 days, then name), sets `assignedRepId` through the same write path as a hand assignment so the `lead_assigned` history row and bell notification are written with "the assignment rules" as the actor, and nothing else on the lead changes.
3. Call it at every creation point where the lead arrives with no rep: CSV import rows with an empty "Assigned rep" (a named rep is kept), hand-add, N8N, campaign import (2.17). Say in the PR which code path each goes through.
4. Admin button "Assign unassigned leads" on the Organizations list (admin only): shows "Assign N unassigned leads to M reps?" first, skips do-not-call, paused and Trash leads, then reports the result (assigned, skipped and why). Works for a few thousand leads without a request that outlives a server action (batch).
5. Settings card (admin only) "Lead rotation": who is in, who is out ("on leave"), how many leads each got in the last 30 days, toggles in/out. Reps see nothing new there.
6. Phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (a "Lead assignment rules (unit 3.3)" section, and the migration list) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand (test routes, seed): import a CSV with and without "Assigned rep", add an organization by hand, run the admin button with a DNC lead among the unassigned, toggle a rep out and see the next lead skip them, check the rotation card and the button's dialog at 390px.

## Out of scope

Assignment by work tab, industry or state (rule 6); the status engine and lead states (Run 2); anything in `smart-table.tsx`'s bulk bar (3.17); Team page and user emails (3.31); Settings signature card (3.23).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
