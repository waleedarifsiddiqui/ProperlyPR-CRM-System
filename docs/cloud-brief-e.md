# Cloud brief E: test runner

Read by cloud worker E. The orchestrator rewrites the "Status" section before each run. Everything else is standing.

## Status

First run. Test **`origin/staging` as it is when you start** (expected at or after the merge of unit 3.35, first-run tours; migrations through `0070_first_run_tours`). Record the exact commit you tested in the report.

## What this lane does

It runs the project's checks against `staging` and reports. It fixes nothing: no change under `src/`, no change under `tests/`, no change to any config. The one file it writes is its report, `docs/test-runs/<YYYY-MM-DD>-<short commit>.md`, on a branch `unit/run-tests-<YYYYMMDD-HHMM>` cut from `origin/staging`, opened as a PR to `staging` (never to `master`, never pushing `staging` or `master`).

The user's standing question is "will pushing this break the app?", so the report must say plainly, at the top: **how many tests passed and failed in each suite, and for every failure whether you read it as (a) a test that is out of date after a deliberate change (name the unit and the done rule that makes the app right), (b) a flaky test (say what you saw on a re-run), or (c) a defect in the app (say what the app does, what the done rules require, and the steps).** Defects come first.

## Steps

1. `npm ci`. Record the time it took.
2. `npm run lint`, `npm run typecheck`, `PGLITE_DATA_DIR=memory:// npm run build`: exit codes. Build output ends with the guide and tours checks; quote a failure in full.
3. Fresh-database migrate: `DATABASE_URL= PGLITE_DATA_DIR=<empty folder> npm run db:migrate` exit 0, and `npx drizzle-kit check` / `npx drizzle-kit generate` ("No schema changes").
4. Unit suite: `npm test` (vitest, `tests/unit`). Passed / failed / skipped, and every failing test's name with its assertion message.
5. e2e suite: `npm run test:e2e` (Playwright, phone + desktop projects; the config starts `next dev` on port 3100 with the fakes and a fresh in-memory database). See the sandbox notes for the browser. Passed / failed / skipped / flaky, and every failing spec with the assertion and the screen.
6. Re-run only the failures once (`npx playwright test --last-failed` or by file) to tell flaky from fixed failures.
7. Write the report, commit it, open the PR. The PR body repeats the report's summary table and the defects list.

## Reading a failure

- The done rules are in `docs/done/*.md`; `docs/done/second-walkthrough-runs.md` (R-numbered rules) wins over older rules. `docs/roadmap.md` says which units landed and when; `docs/known-limits.md` lists behaviour the user accepted.
- Tests were waived by the user for the units built on 2027-01-01 ("no tests at all"), so many specs lag the app. Examples: unit 3.35 (first-run tours) puts a tour card (`role="dialog"`) on every screen the first time a seeded user opens it, which specs using `getByRole("dialog")` or clicking through may trip over; 3.10 added contacts to the lead record; 4.3b added Source; 6.5 added Send to Google Sheet; 3.36 opens Google in a popup; 3.37/3.37b changed AI model plumbing (the draft note wording is back to what older tests expect).
- A test that asserts something a done rule forbids is out of date, not a defect. A test that asserts something a done rule requires, and the app fails it, is a defect even if the test is old.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`. The project's Playwright (1.66.x) expects build 1260. Try, in order: (1) `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers` with a symlink `/opt/pw-browsers/chromium-1260 -> chromium-1243` (and the same for `chromium_headless_shell-1260` if a headless-shell folder exists), then `npm run test:e2e`; (2) if Playwright refuses the build, run the suite with `--headed=false` against the chrome binary through `launchOptions.executablePath` set from an environment variable **only if the config already supports one** (do not edit the config); (3) if neither works, run the unit suite and the build/migrate checks, drive the app with one-off Playwright scripts from your scratchpad for the screens the failing specs cover, and say in the report that the e2e suite could not run in the cloud and why.
- No Agent tool in the sandbox; this lane needs no review gate (it changes no code). Do not run `claude -p`.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox. The real Anthropic, JustCall and Google services are out of scope here: the sandbox has no keys and must not be given any. The fakes are what the config uses.
- If `origin/staging` moves while you run, finish on the commit you started with and name it.

## Out of scope

Fixing anything. Touching `.env*`, `docs/internal/`, or any file but your report. Opening more than one PR.
