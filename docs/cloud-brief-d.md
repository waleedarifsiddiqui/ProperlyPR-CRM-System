# Cloud brief D

Read by cloud worker D. The orchestrator rewrites this file before each run.

## Status

Unit **3.35d: first-run tours for the remaining pages** (rule 12 of `docs/done/first-run-tours.md`). Base your branch `unit/3.35d` on `origin/staging` at **08668a3 or newer** (3.35, 3.35b and 3.10b are in; migrations through `0070_first_run_tours`, journal 71). Open a PR to `staging`; never push `staging` or `master`. Open questions: number from **970**.

Another unit, 3.35c (the lead panel's tour), is being built locally at the same time and changes `src/components/tours/tour-host.tsx` and `src/lib/tours.ts` (a new `lead-panel` screen key). To keep the merge simple: **do not edit `tour-host.tsx`**; in `src/lib/tours.ts` add your keys and mappings in their own clearly marked block; put your tour text in new files under `src/tours/` rather than rewriting existing ones (adding one step to `work.ts`'s Today tour is fine). If `staging` moves while you build, merge `origin/staging` into your branch and resolve.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md`. Write no new tests, update none, run none: no Playwright suite, no `npm test`. Your gate is `npm run lint`, `npm run typecheck` and `PGLITE_DATA_DIR=memory:// npm run build` (the build runs the tours check), all exit 0, plus the hand checks below. List tests now out of date in the PR.

## Done rules

`docs/done/first-run-tours.md` rules 1, 3–9 and **12** (read the whole file; rules 10 and 11 belong to other units). `docs/done/all-features.md` rules 3 (no sideways scroll at 390 px) and 6 (Help pages current). `docs/done/second-walkthrough-runs.md` (R-numbered rules) wins over older rules. No new migration.

## Read first

- `src/lib/tours.ts`: `TourScreen`, `TOUR_SCREENS`, `tourScreenFor` (maps a path to a screen key; today `organizations/import` and `organizations/new` are in `ORGANIZATION_SUB_SCREENS` and return null, `/emails-due`, `/leaderboard/<id>` and `/sales-analytics/<id>` return null), `isAdminOnlyScreen`, `screenName`, `checkTourCatalog` (2–8 steps, anchors must exist in `src/`, reps see at least two steps, `adminBody` rules from 3.35b).
- `src/tours/index.ts` and `src/tours/work.ts` (how tours and steps are written: `screen`, `steps[]` with `anchor`, `title`, `body`, optional `admin`/`adminBody`, last step `help` link), `src/server/tours-check.ts` (what the build enforces; it also checks every `sections.ts` slug and Settings folder has a tour — your new keys must be counted the same way), `src/components/settings/tours-card.tsx` ("seen n of N": N must include the new tours; "Restart tours" resets them).
- The screens: `src/app/(app)/organizations/import/page.tsx` and its components (the CSV flow), `src/app/(app)/organizations/new/page.tsx`, `src/app/(app)/emails-due/page.tsx` + `src/components/sales-inbox/emails-due.tsx`, `src/app/(app)/leaderboard/[userId]/page.tsx`, `src/app/(app)/sales-analytics/[userId]/page.tsx`, `src/components/shell/top-bar.tsx` (search / Ctrl K, already has `data-tour` anchors) and `src/components/shell/mobile-nav.tsx` (the phone Menu).
- Help pages to link from each last step: `docs/guide/reps/import-csv.md`, the add-an-organization page, the emails-due / sales-inbox page, the leaderboard and sales-analytics pages (find them by their `screens` lines; `src/lib/help-for-screen.ts` shows how a path maps to pages).
- `docs/architecture.md`: grep "First-run tours"; never read it whole.

## What to build

1. **Three new tours**, each 2–8 steps, anchored on real parts, same buttons, seen-state, 390 px bottom sheet and Help link as the others:
   - `organizations/import` — upload, column mapping, who the leads go to, what happens after (every imported lead starts as New), the result/errors.
   - `organizations/new` — the form's parts and what "Save" does.
   - `emails-due` — what the list is, the due time, how to send from it, the link to the lead.
   Seen-state keys follow the screen key. Reps and admins share steps unless a part is admin-only (then `admin: true` or `adminBody`).
2. **Drill-downs:** `/leaderboard/<userId>` and `/sales-analytics/<userId>` map to their parent screen (`leaderboard`, `sales-analytics`) in `tourScreenFor`, so the parent's tour shows there if unseen and nothing extra. Make sure the parent's anchors exist on the drill-down page, or the host's "no tour when none of the parts is on the page" rule leaves it quiet — say which happens in the PR.
3. **One extra step on the Today tour** for Search / jump to (Ctrl K) and, on phones, the Menu button: anchored on the top bar's search (desktop) with the body saying what Ctrl K does and that the phone's Menu holds the same screens. Today is at the 8-step cap: fold it into an existing step (the one nearest the top bar) rather than dropping one, and say so.
4. Counts on the Settings Tours card go up by three for everyone.
5. Docs: `docs/guide/reps/tours.md` (the new count and a line for the new tours), `docs/architecture.md` First-run tours section (the new keys and the drill-down mapping), `docs/known-limits.md` only for anything left unmet.

## Checks and hand checks

The gate above. Then run the app (`next dev` on 3100, e2e env from `playwright.config.ts`, `POST /api/test/seed`) and, with one-off Playwright scripts against the sandbox's Chromium (see below): as a rep, open Organizations → Import → the tour starts (quote the step titles); skip, reopen → no tour; same for New and Emails due; open a rep's Leaderboard page → the Leaderboard tour shows if unseen; Today's top-bar step mentions Ctrl K; Settings Tours card shows the new total; at 390 px each new tour shows as a bottom sheet with no sideways scroll (`scrollWidth === clientWidth`). Put the evidence in the PR.

## Out of scope

The lead panel (3.35c), the email composer, the dialer dock and the Merge dialog (3.35e, another run), any change to existing tours beyond the Today step, any change to the screens' own behaviour.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for hand checks, start `next dev` on port 3100 with the env the config's `webServer` block sets, seed, and drive it with one-off Playwright scripts that pass `executablePath`.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. Run `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(git status:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` in the background with your summary and the diff. A fresh process per review. Two FAILs in a row → stop and report BLOCKED in the PR.
- If another migration took a number you need (you need none), renumber; `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable.
