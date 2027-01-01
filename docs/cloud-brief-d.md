# Cloud brief D

Read by cloud worker D. The orchestrator rewrites this file before each run.

## Status

Unit **3.35e: first-run tours for the overlays and Emails due** (rule 12 of `docs/done/first-run-tours.md`, the parts 3.35d left: the email composer, the dialer dock, the Merge duplicates dialog, and the Emails due tab). Base your branch `unit/3.35e` on `origin/staging` at the commit that merges `unit/3.35c` (message "Merge unit/3.35c …") or newer: 3.35c (the lead panel's tour) and 3.35d (Import, Add organization, drill-downs) are both in. Open a PR to `staging`; never push `staging` or `master`. Open questions: number from **980**.

You may edit `src/components/tours/tour-host.tsx` in this unit (the 3.35d restriction was only to avoid a clash with 3.35c, which has now merged).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` for the tour units. Write no new tests, update none, run none. Your gate is `npm run lint`, `npm run typecheck` and `PGLITE_DATA_DIR=memory:// npm run build` (the build runs the tours check), all exit 0, plus the hand checks below. List tests now out of date in the PR.

## Done rules

`docs/done/first-run-tours.md` rules 1, 3–9 and **12** (read the whole file). `docs/done/all-features.md` rules 3 (no sideways scroll at 390 px) and 6 (Help pages current). `docs/done/second-walkthrough-runs.md` (R-numbered rules) wins over older rules. No new migration.

## Read first

- **How a tour runs inside a dialog (the pattern to copy):** `src/components/tours/lead-panel-tour.tsx` and the `panel` option of the step card in `src/components/tours/tour-host.tsx` (3.35c): anchors looked up only inside the dialog, the dialog's own scroll areas, placement beside/over the dialog, Esc closes only the tour, `crm:tours-off` event in `tour-events.ts`, a screen tour open underneath hides and resumes. `src/server/tours-check.ts` (what the build enforces; 3.35c's `LEAD_PANEL_FILE` check is the model for "anchors must live in this file"), `src/lib/tours.ts` (`TourScreen`, `TOUR_SCREENS`, `tourScreenFor`, the 3.35c and 3.35d marked blocks), `src/tours/index.ts`, `src/components/settings/tours-card.tsx`.
- **The overlays:** `src/components/email/email-composer.tsx` (Write email: To, subject, body, templates/signature, AI draft note, Send), the dialer dock (`src/components/dialer/dialer-dock.tsx` and the parts under `src/components/dock/`: `call-outcome-prompt.tsx`, `call-script-panel.tsx`, `dial-entry.tsx`, `inbound-call-card.tsx`; `fake-dialer-client.ts` is what tests drive; `src/lib/dock.ts`, `src/server/dock.ts`; 3.33 built the in-app dialer), `src/components/review/merge-dialog.tsx` (Merge duplicates), the Emails due tab: `src/app/(app)/emails-due/page.tsx` redirects to `/sales-inbox?tab=due`; `src/components/sales-inbox/emails-due.tsx`, `inbox-tabs.tsx`.
- Help pages to link: grep `docs/guide/reps` for "Write email", "dialer", "Merge", "Emails due" (`src/lib/help-for-screen.ts` shows how a path maps to pages).
- `docs/architecture.md`: grep "First-run tours"; never read it whole. `docs/known-limits.md` rows from 3.35c about the panel tour.

## What to build

1. **Four tours**, each 2–8 steps, anchored on real parts, same buttons, seen-state, 390 px sheet, Help link on the last step:
   - `email-composer` — fires the first time the composer opens (from a lead, Today, Emails due): To and the permission state, subject/body, templates and signature, the AI-draft note and "check every word", Send / Save draft. Inside the dialog like the panel tour.
   - `dialer-dock` — fires the first time the dock opens for a call: the number and the lead, mute/hang up, the outcome buttons and the note, the script beside it, "the dock stays while you move around".
   - `merge-duplicates` — fires the first time the Merge dialog opens: which record wins, what is kept from the other, Undo/history, the Merge button.
   - `emails-due` — the Sales inbox's Emails due tab (`/sales-inbox?tab=due`): what the list is, the due time, how to send from it, the link to the lead. Decision (orchestrator, open question 970): the host reads the `tab` query and `tourScreenFor(path, tab)` maps `/sales-inbox?tab=due` to `emails-due` — 3.35d's worker tried this and it fired correctly; keep the existing Sales inbox tour as it is (its "Inbox and Emails due" step stays).
   Seen-state keys follow the names above. Reps and admins share steps unless a part is admin-only.
2. **Layering:** an overlay tour hides any screen or panel tour under it and lets it resume, the way 3.35c does for the panel; "Turn off tours" on any host closes the others without marking them seen; Esc inside a tour closes only the tour. The dock is not modal: say in the PR how the dock tour sits relative to an open lead panel and its tour (one at a time; the one that opened last shows).
3. **Build check:** each overlay tour's anchors must live in that overlay's file(s), as 3.35c does for the panel.
4. Tours card counts go up by four for everyone (reps 22 → 26, admins 30 → 34); Restart resets them.
5. Docs: `docs/guide/reps/tours.md` (count and a line per new tour), `docs/architecture.md` First-run tours section, `docs/known-limits.md` only for anything left unmet.

## Checks and hand checks

The gate above. Then run the app (`next dev` on 3100, e2e env from `playwright.config.ts`, `POST /api/test/seed`) and drive it with one-off Playwright scripts against the sandbox's Chromium (see below): as a rep, open a lead → Email → the composer tour starts (quote the step titles); skip, reopen → no tour; same for the dock (start a call with the fake dialer), Merge duplicates (Review → a duplicate pair) and Emails due; Esc closes only the tour and the overlay stays; Turn off tours from the dock tour leaves any hidden screen tour unseen; Settings Tours card shows the new totals; at 390 px each tour is a sheet with no sideways scroll (`scrollWidth === clientWidth`) and the overlay still scrolls. Put the evidence in the PR.

## Out of scope

Any change to how the overlays themselves behave, existing tours beyond what layering needs, tests (waived), a migration.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there (the proxy refuses `cdn.playwright.dev`). The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243`; for hand checks start `next dev` on 3100 with the env the config's `webServer` block sets, seed, and drive it with one-off Playwright scripts that pass `executablePath` (or symlink `/opt/pw-browsers/chromium-1260 -> chromium-1243` with `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`).
- **Review in the cloud:** spawn a fresh `review-gate` agent with the Agent tool if it is available; if not, run `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(git status:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` with your summary and the diff. A fresh process per review. Two FAILs in a row → stop and report BLOCKED in the PR.
- Six Phase 8 units (8.2–8.7) are building at the same time on other lanes and touch Today, the lead panel, the inbox and the composer's callers; they do not touch the tours files. If `staging` moves while you build, merge `origin/staging` into your branch before the PR and re-run the gate.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable.
