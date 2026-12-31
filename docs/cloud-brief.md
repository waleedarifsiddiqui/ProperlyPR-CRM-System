# Cloud brief

Read by cloud worker A (scheduled task "ProperlyPR CRM cloud worker (on demand)"). The orchestrator rewrites this file before each run.

## Status

Re-run note (2027-01-01 03:35 PKT): the first run of this brief was BLOCKED because the rules file was not yet on `staging`; it is now (commit c6854fb and later). Build normally.

Unit **3.23** is assigned: every email from "Hunza Khan <hunza.k@properlypr.com>", signed with his name. Base: `staging` at or after `8b80430` (pull first; use the head you get). Branch `unit/3.23`. Open questions numbered from **170**.

## Done rules

`docs/done/sender-identity.md` (all rules) and `docs/done/all-features.md` (rule 4 waived below) (rule 6 on `docs/guide/` does not apply yet). It supersedes `docs/done/follow-up.md` 9b for the sender name and signature; 9b's "never the rep's name or phone" still stands. `docs/done/shared-sender.md` (unit 2.15) still applies: the address stays hunza.k@properlypr.com through the one shared Gmail grant.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/lib/shared-sender.ts` (`SHARED_SENDER_FROM`), `src/server/email-message.ts` (From is fixed there), `src/server/step-email.ts`, `src/server/email-templates.ts`, `src/lib/email-templates.ts` (the sign-off the templates and AI drafts use, unit 5.2: "ProperlyPR" + company phone), the AI draft prompt (grep `src/server` for "ProperlyPR" and "sign"), and the Settings company-phone card (grep `src/components/settings` for "Company phone").
- Tests that pin the old sender or sign-off: grep `tests` for `ProperlyPR <`, "ProperlyPR" and "signature".
- `docs/architecture.md`: grep "Shared sender", "5.2", "sign-off". `docs/known-limits.md`.

## What to build

1. Display name "Hunza Khan" on every outgoing email (the From header); the address unchanged.
2. A signature block appended to every email the CRM sends (compose panel, templates, AI drafts, step emails): name, title, ProperlyPR, company phone (from Settings), website. Admin-editable text on Settings beside the company phone, with a sensible default; the compose panel shows it read-only under the body so the rep sees what goes out. No second signature from templates or AI drafts; never the rep's name or phone.
3. Update templates, the AI prompt, docs and tests accordingly. No migration if the signature can live in the existing company settings table; otherwise one migration (next number after the highest in `drizzle/`).

## Checks and baselines

`npm run check`: 66 unit files / 1830 tests at the base (more if 3.7e has merged; read the count you get at the base). Playwright about 331 passed / 17 skipped at the base. Known flaky specs: `organization.spec.ts:104`, `dock.spec.ts:389/335/432`, `follow-up.spec.ts:100` (phone), `follow-up-surfaces.spec.ts:99` (phone), `shell.spec.ts:76`, `workspace.spec.ts:410`, `click-to-call.spec.ts:297` (phone).

## Out of scope

Per-rep senders; changing the shared Gmail grant; the AI drafting logic beyond the sign-off; the status dropdown (unit 3.7e, in progress locally: don't touch `src/components/leads/lead-record-parts.tsx`, `use-lead-actions.ts`, `src/server/leads.ts` status path, `src/server/follow-up.ts`).

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
