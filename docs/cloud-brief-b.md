# Cloud brief B

Read by cloud worker B (scheduled task "ProperlyPR CRM cloud worker B (on demand)"). The orchestrator rewrites this file before each run.

## Status

Re-run note (2027-01-01 03:35 PKT): the first run of this brief was BLOCKED because the rules file was not yet on `staging`; it is now (commit c6854fb and later). Build normally. If `developer.justcall.io` cannot be fetched from the sandbox, rely on the endpoint already named in the `src/server/justcall-api.ts` comments and the documented `sales_dialer_create_campaign_v21` page, and say so in the report.

Unit **3.24** is assigned: create a JustCall campaign from the CRM. Base: `staging` at or after `8b80430` (pull first; use the head you get). Branch `unit/3.24`. Open questions numbered from **180**.

## Done rules

`docs/done/justcall-campaign-create.md` (all rules; rule 2 first: verify from JustCall's API documentation, with WebFetch, that a sales-dialer campaign can be created through the API, and record the endpoint; if it cannot, stop and report BLOCKED with what the API allows) and `docs/done/all-features.md` (rule 4 waived below) (rule 6 on `docs/guide/` does not apply yet). The export rules of units 2.16/2.17 still apply: `grep -l -i justcall docs/done/*.md`.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/server/justcall-api.ts`, `src/server/justcall-export.ts`, `src/server/outreach.ts`, the fake JustCall used in tests (grep `src/server` and `tests` for "fake" and "justcall"), the bulk "Add to JustCall campaign" box (grep `src/components/leads` for "campaign"), the Sales Dialer page (`src/server/sales-dialer-page.ts`, unit 2.18) and the campaign records of 2.16/2.17.
- `docs/architecture.md`: grep "JustCall", "2.16", "2.17", "2.18". `docs/known-limits.md`, `docs/deployment.md` (JustCall section).

## What to build

A "New campaign" choice in the bulk Add to JustCall campaign box: name, confirm, the CRM creates the campaign in JustCall, adds the selected leads with the same skips and result message as today, records the campaign so the Sales Dialer page lists it at once. Fake JustCall supports creation in tests; the real client calls the verified endpoint; errors are reported in the result message, nothing half-done (if creation succeeds and adding fails, say so and keep the campaign record).

## Checks and baselines

`npm run check`: 66 unit files / 1830 tests at the base (more if other units have merged; read the count you get). Playwright about 331 passed / 17 skipped. Known flaky specs: `organization.spec.ts:104`, `dock.spec.ts:389/335/432`, `follow-up.spec.ts:100` (phone), `follow-up-surfaces.spec.ts:99` (phone), `shell.spec.ts:76`, `workspace.spec.ts:410`, `click-to-call.spec.ts:297` (phone).

## Out of scope

Select-all across pages (unit 3.17, later); the Sales Dialer page beyond listing the new campaign; the status dropdown (unit 3.7e, in progress locally: don't touch `src/components/leads/lead-record-parts.tsx`, `use-lead-actions.ts`, the status path in `src/server/leads.ts`, `src/server/follow-up.ts`).

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
