# Cloud brief

Read by cloud worker A (scheduled task "ProperlyPR CRM cloud worker (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.17** is assigned: select all leads that match across pages, and bulk actions on the whole selection. Base: `staging` at or after `4ccd876` (pull first; use the head you get). Branch `unit/3.17`. Open questions numbered from **240**.

Your run instructions were written when cloud runs could review; they can't (see "Cloud sandbox notes"). Where they say to run the review gate or open a normal PR, this brief wins.

## Done rules

`docs/done/select-all.md` (all rules) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Rule 2's "bulk status changes count as the rep's log of the outcome" means: call the existing status-change path (`changeStatusAs` in `src/server/leads.ts`) per lead; do not add a second way of logging an outcome. Standing decisions: "yes dnc should also block calls and export to justcall" (do-not-call leads are skipped by JustCall/Sales Dialer/Instantly adds and the result says so).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/components/leads/smart-table.tsx` (the list, its checkboxes and bulk bar), the bulk-action components it opens (`justcall-export.tsx`, `instantly-campaign.tsx`, `sales-dialer.tsx`), `src/app/actions/leads.ts`, `src/app/actions/trash.ts`, `src/server/leads.ts` (bulk status/assign, `filtersFor`), `src/server/trash.ts` (3.22's typed-DELETE bulk trash), `src/lib/lead-query.ts` (`EXPORT_LIMIT` 10 000, the filter/sort model: the "all matching" selection must be the same query as the list and the CSV), `src/lib/justcall-export.ts` / `src/lib/instantly-campaigns.ts` (200-per-request limits: batch above them).
- `docs/architecture.md`: grep "smart-table", "Bulk", "EXPORT_LIMIT", "Typed DELETE (unit 3.22)", "Sales Dialer campaigns (unit 2.16)". Never read it whole. `docs/known-limits.md`.
- Branch `origin/unit/3.24` (under local review, may merge into staging while you work) changes `smart-table.tsx` and `sales-dialer.tsx` (a "New campaign" choice in the Add to Sales Dialer picker). Before you push, merge whichever of `origin/unit/3.24` or `origin/staging` holds those changes into your branch and resolve, so the PR doesn't conflict.

## What to build

1. Page select-all selects the page; a bar then offers "Select all N matching" (the whole filtered result, same filters and sort as the list) and a number box to select the top N of the current sort, capped at `EXPORT_LIMIT`; the bar always shows the count and has Clear.
2. Every bulk action (status, assign, JustCall campaign, Instantly, Sales Dialer, Trash with 3.22's typed DELETE above its threshold, CSV) works on the whole selection, batched on the server (keep each provider's per-request limit), with the same confirmations as today, and a result that says changed / skipped and why (do not call, Trash, no phone).
3. Over a few hundred leads: progress shown, page usable, no request that runs longer than a server action may (batch from the client or run server-side in chunks and poll; your call, say which and why).
4. Phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (a "Select all (unit 3.17)" section) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand with the fake JustCall/Instantly (test routes) at least: select all matching over more than one page, bulk status, bulk Trash, CSV; a rep and an admin.

## Out of scope

Changing which bulk actions exist; the status engine (`src/lib/follow-up.ts`, `src/server/follow-up.ts`, `src/lib/statuses.ts`, the status path in `src/server/leads.ts`: Run 2 is rewriting them locally; only call them); time parsing (3.15, cloud C); contact-stop logic (3.30, cloud D); email sender (3.23).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **There is no review in the cloud.** The worker has no Agent tool, and the auto-mode classifier refuses `claude -p --agent review-gate` (two runs were blocked on it). Do not attempt either. Instead, when the gate passes and you have checked the unit by hand: commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch and fixes or merges from there. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
