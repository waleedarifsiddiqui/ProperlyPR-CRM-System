# Cloud brief C

Read by cloud worker C (scheduled task "ProperlyPR CRM cloud worker C (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.22** is assigned: typed confirmation before deleting many. Base: `staging` at or after `14210ca` (pull first). Branch `unit/3.22`. Open questions numbered from **190**.

## Done rules

`docs/done/delete-confirm.md` and `docs/done/all-features.md` (rule 4 waived below; rule 6 does not apply yet).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

The Trash flows: grep `src/components/leads` and `src/app/actions` for "Trash", "deleted", "Undo"; the Trash page (`src/components/trash` or grep "Permanently"); bulk actions in `src/components/leads/smart-table.tsx`; any other bulk delete (tasks, campaign contacts, imports: grep "delete" in `src/app/actions`). `docs/architecture.md`: grep "Trash", "soft delete". Read `C:\Users\SHAH\.claude\skills\frontend-design\SKILL.md` is not reachable from the cloud: match the existing app's confirm boxes exactly (dark theme, phone first).

## What to build

Rule 1: moving more than one lead to Trash, and any permanent delete from Trash, requires typing DELETE (exact, upper case) before the button works; the box names the count and the first few organizations. One lead to Trash stays one tap with Undo. Rule 2: the same box for other bulk deletes that exist when more than one item is affected. Server side: the typed confirmation is a required field of the bulk/permanent action, not only a disabled button.

## Out of scope

Everything else; in particular don't touch the status controls, Today or the slide-over (another worker's Run 4 is changing `lead-record-parts.tsx`, `lead-slide-over.tsx`, `today-*`, `workspace-provider.tsx`, `use-lead-actions.ts`); if your change must touch `smart-table.tsx`, keep it to the bulk-delete handler and the confirm box.

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
