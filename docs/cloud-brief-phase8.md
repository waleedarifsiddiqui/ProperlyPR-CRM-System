# Phase 8 in the cloud: what every lane shares

Read by cloud workers A, B, C, F, G and H. Each lane's own brief (`docs/cloud-brief.md`, `-b.md`, `-c.md`, `-f.md`, `-g.md`, `-h.md`) names its unit and points here for the rest. The orchestrator rewrites these files before each run.

## The assignment

`docs/done/rep-workflow-fixes.md` is the user's assignment, saved word for word, and it is the done-rules file for units 8.1–8.7. Read the whole file once. Your unit is one numbered section; that section's named checks (for example 3A–3C) plus the **Working rules** are your done rules. `docs/done/second-walkthrough-runs.md` (R-numbered rules) wins over older rules files; `docs/done/all-features.md` still applies where it does not conflict (rule 3: no sideways scroll at 390 px; rule 6: Help pages current). Never edit `docs/done/*.md` or `docs/roadmap.md`.

**Tests are on for Phase 8.** The "no tests at all" waiver some older briefs mention does not apply. Each named check needs an actual test (browser coverage for the rep walkthrough; service, database and worker assertions for the underlying behaviour), run immediately after the fix, and the report must give the test name, the exact rerun command, expected and observed result, status and evidence path. A check that already passes is recorded as passing with its evidence, not skipped.

## Seven units, six lanes, one staging branch

| Unit | Section | Where |
| --- | --- | --- |
| 8.1 | 1. Today overdue counts | local worker, started 2027-01-01 ~10:07 pm PKT (branch `unit/8.1`) |
| 8.2 | 2. The 38 unscheduled leads | cloud lane A (`unit/8.2`) |
| 8.3 | 3. Blocked emails | cloud lane B (`unit/8.3`) |
| 8.4 | 4. Meeting labels, deadlines, recovery | cloud lane C (`unit/8.4`) |
| 8.5 | 5. Email-reset case | cloud lane F (`unit/8.5`) |
| 8.6 | 6. Suppression | cloud lane G (`unit/8.6`) |
| 8.7 | 7. Return-to-results path | cloud lane H (`unit/8.7`) |

All run at once, so merges will collide unless everyone keeps to these habits:

- **Base** your branch on `origin/staging` at **49f7063 or newer** (the first run of these lanes stopped on 2027-01-02 before anything was pushed; start fresh from the new staging, which now has unit 8.1's Today rewrite and the shared clock). Before opening the PR, `git fetch` and merge `origin/staging` into your branch; resolve, re-run the gate, then push.
- **New files first.** Put new logic in new modules (`src/lib/<topic>.ts`, `src/server/<topic>.ts`, `src/components/<area>/<topic>.tsx`) and wire them in with the smallest possible edit to the shared file. Do not reformat, reorder or "tidy" code you did not need to change.
- **Shared hot spots** (several lanes will touch them; edit in a clearly commented block, one per lane, and never rewrite): `src/components/today/today-view.tsx` and `today-tasks.tsx` (8.1 is reworking the header and sections right now: add a component, do not restructure), `src/components/leads/lead-slide-over.tsx` and `lead-work.tsx` (the lead panel), `src/components/sales-inbox/emails-due.tsx`, `src/components/meetings/*`, `src/lib/obligation.ts`, `src/server/follow-up.ts`, `src/server/today-work.ts`, `src/lib/follow-up-view.ts`, `src/server/test-routes.ts` and the seed route under `src/app/api/test/seed`.
- **Fixtures:** add your section's fixture as its own seed scenario (a new file under the test fixtures, or a new named scenario in the seed route) rather than changing the default seed that every other spec relies on.
- **No migration unless the section cannot be met without one.** If you need one, say so in the PR title; the orchestrator renumbers at merge. Any `ALTER TYPE … ADD VALUE` goes in its own migration.
- **Docs:** Help pages under `docs/guide/reps` / `docs/guide/admins` for anything a rep sees; `docs/architecture.md` (grep for the section you touch, never read it whole); `docs/known-limits.md` only for what you leave unmet.

## Push early, push often (added 2027-01-02)

The first run of lanes A, C, G and H was cut off after two and a half hours with one to two hours of reviewed work never pushed, and the sandboxes were gone with it. So:

- Push `unit/8.<n>` to origin **as soon as the first tests pass**, and again after every review verdict and every fix. A push is cheap; a lost sandbox is not. Commit messages `8.<n>: <what>`.
- Keep a running `REPORT.md` in your branch root (it is deleted before the merge) with the four report items filled in as you go; push it with the rest. If the session stops, the orchestrator can finish from it.
- Units 8.3 and 8.5 are landing on `origin/staging` while you run (blocked-email explanation on Today, Emails due, lead panel, tasks; the email-reset case on a fixed clock with `src/server/email-reset-scenario.ts`). Merge `origin/staging` before the PR as above.

## The fixed clock

The Working rules freeze the default test clock at **January 1, 2027, 11:50 AM ET** (`2027-01-01T16:50:00Z`), sales day in `America/New_York`, overridable for deadline tests. Unit 8.1 is adding the helper; use the same shape so the merges are clean:

- `src/lib/clock.ts` exporting `now(): Date` — the single place the server, the scheduler and the browser read "now" from. In production it returns the real time.
- `POST /api/test/clock { "now": "<ISO>" }` sets the override, `{ "now": null }` clears it; served only when `E2E_TEST_ROUTES=1`, like the other test routes.
- `tests/e2e/helpers/clock.ts` exporting `setClock(page|request, iso)` and `resetClock(...)`.

`src/lib/clock.ts`, `src/app/api/test/clock/route.ts` and `tests/e2e/helpers/clock.ts` **already exist on staging** (unit 8.1, merged 6666b4a); use them as they are, never recreate them. If not, create exactly that and expect a trivial merge. Do not invent a second mechanism.

## How to run things in the cloud sandbox (learned 2026-12-31 and 2027-01-01)

- `npm ci` (Node 22.24 there; `engines` asks for ≥ 24.15 and only warns). Unit tests: `npm test -- <files>`; bare `npx vitest run` fails to find the runner.
- **Browser:** `npx playwright install` is refused (the proxy blocks `cdn.playwright.dev`). The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243`. This works: `ln -s /opt/pw-browsers/chromium-1243 /opt/pw-browsers/chromium-1260 && ln -s /opt/pw-browsers/chromium_headless_shell-1243 /opt/pw-browsers/chromium_headless_shell-1260` then `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx playwright test <files>`. Do not edit `playwright.config.ts` to point at a binary.
- **Memory:** one `next dev` serving the whole e2e suite gets killed about 160 tests in. Run the full suite in batches of spec files with a fresh server each (the config's `webServer` starts one per `playwright test` invocation); your own section's specs can run alone.
- **Baselines:** the suites are stale from units built under the tests waiver. On eff18ea expect roughly **204 unit failures of 1,856** and **210 e2e failures of 354** before you change anything (see `docs/test-runs/2027-01-01-4ab4199.md` for the list by reading). Also, the three e2e setup projects (`mailbox`, `mailbox-off`, `company`) fail on 3.23 wording, so run the `phone`/`desktop` projects directly against a seeded server, as that report did. Record the baseline on your base commit, then report only the difference you caused. Fix a stale test only when it covers your section. A first-run tour card (`role="dialog"`, unit 3.35) appears on every screen for a fresh user; dismiss it in your helpers rather than changing tours.
- **Review gate:** spawn a fresh `review-gate` agent with the Agent tool as `.claude/agents/feature-worker.md` says. If the Agent tool is missing in the sandbox, run `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(git status:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` with your summary and diff in the file. Give the reviewer `timeout 2400`; if it produces no verdict file in 40 minutes, kill it and start one fresh process (one lane lost two hours to a hung reviewer). Fresh process per review; two FAILs in a row → stop, report BLOCKED in the PR with both verdicts and what you tried between them.
- **Unreachable:** `developer.justcall.io`, `help.justcall.io`, `glama.ai`. The real Anthropic, JustCall, Gmail and Calendar services are out of scope: the sandbox has no keys, must not be given any, and "Keep deployment and provider traffic outside this task" is a Working rule. Use the fakes (`E2E_TEST_ROUTES=1`, the fake base-URL variables in `playwright.config.ts`).
- If `origin/staging` moves while you run, merge it before the PR as above; if a merge is ugly, say so in the PR instead of guessing.

## The PR

Title `8.<n>: <one line>`. Body = your full report in the shape the assignment's "Final verification and report" asks for, limited to your section: (1) verified cause, change, affected files, before/after rep behaviour, cases that passed before changes; (2) every named check with test name, rerun command, expected/observed, status, evidence path, fakes vs verified; existing unrelated failures you saw; (3) counts and fictional row IDs where the section asks for them; (4) migration/rollback notes and unresolved dependencies. Plus: the reviewer's verdict line quoted exactly, open questions numbered as your lane's brief says, branch and commit hash, and a short "cloud run" section. Keep live lead details out.
