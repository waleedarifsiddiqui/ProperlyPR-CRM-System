# Cloud brief C

Read by cloud worker C. The orchestrator rewrites this file before each run.

## Status

A technical-docs consistency sweep, docs only: **`docs/architecture.md`, `docs/deployment.md`, `docs/known-limits.md` and `docs/api.md` brought in line with the code on staging** after today's ten units and their migration renumbering (the units' own 0057/0060/0061/0066 migrations became 0064-0069 at merge). Branch `unit/run-docs-sweep`.

Staging is at **f3fdb2e** (today: 4.2, 3.13, 3.11, 3.33, 3.34, 3.10, 4.3b, 6.5 and 4.6 all landed; migrations through `0069_call_scores`, journal 70). Base your branch on `origin/staging` at that commit or newer. Open a PR to `staging`; never push `staging` or `master`. Read `AGENTS.md` first. Search `docs/architecture.md` with Grep; never read it whole.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

No feature rules (no code changes). Keep each file's existing structure and voice; fix, don't rewrite. `docs/architecture.md` is large: work section by section with Grep and line ranges, never load it whole into one read.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `drizzle/meta/_journal.json` and `ls drizzle/*.sql` (the truth for migration names and numbers), `src/db/schema.ts` comments, `src/server/job-list.ts` (the truth for scheduled jobs), `src/lib/audit.ts` (the truth for audit actions — compare with the coverage table in architecture.md), `src/lib/sections.ts`/`src/components/shell/sections.ts` (the screen list), `docs/roadmap.md` (which units are done), the "Migrations" list and every "(unit N.N)" section in architecture.md.

## What to build

1. Migrations: every mention of a migration number in the four docs and in `src/db/schema.ts` comments matches the journal (0064 ai_meeting_drafts, 0065 call_scripts, 0066 several_contacts, 0067 lead_source, 0068 google_sheets, 0069 call_scores); the Migrations list in architecture.md is complete and in order.
2. Jobs: the scheduled-jobs list in architecture.md and deployment.md matches `job-list.ts` (names, cadence, what each does), including `sheets.live_report` and `call_score.make`.
3. Audit coverage table: every action in `src/lib/audit.ts` appears once with the right group and target; nothing listed that the code no longer writes.
4. Stale statements: find and fix sentences the day's units made wrong — for example that Call opens JustCall's own window, that the dock choice applies "on next load", that Help is only at /help, that a lead has one contact, that exports go only to a zip, single-model statements ("claude-opus-5-5" everywhere) which 3.37 is about to change (say "see unit 3.37" rather than guessing).
5. Contradictions between the four files (deployment says one thing, architecture another): resolve to what the code does and note each in `docs/DOCS-SWEEP-2027-01-01.md` with the line numbers, plus anything you could not settle as a question numbered from 960.

## Checks and baselines

`npm run build` exit 0 and `npm run lint` exit 0 (docs changes must not break the guide validation or lint). A grep for each old number (`0057_ai_meeting`, `0060_call_scripts`, `0061_call_scores`, `0066_lead_source`, `0066_google_sheets`) returns nothing outside git history and the sweep file. Review per the sandbox notes: the reviewer checks ten random claims in the docs against the code.

## Out of scope

Any change under `src/` except migration-number comments in `src/db/schema.ts`; the Help guide pages (lane B has them); the roadmap, decisions and open-questions files; the done-rules files.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
