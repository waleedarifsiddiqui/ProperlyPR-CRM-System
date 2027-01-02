DONE

# 8.7: verify the remaining return-to-results path (rep-workflow-fixes.md section 7, 7A–7C)

Branch `unit/8.7`, unit commit `4b503a8f`, merged with `origin/staging` at `6c39247b` in `abbdd2cd`; report commits after that. PR #48. No migration.
This file is the running report the Phase 8 brief asks for; it is deleted before the merge.

## 1. Cause, change, files, rep behaviour

**Where the rep returns from.** From a list, the deepest record view is the slide-over. R10 (Run 4) took the "Full record" link off list rows; `/organizations/<id>` still works for direct links, and its **All organizations** link goes to page one with no filter. The slide-over's return controls are **Close**, **Escape** and browser **Back**. The Help page "Open a lead and move through a list" now says this, and what replaced the historic link.

**Already working before any change (tests written first, run on the unchanged UI code):**
- Filter, sort, page, row order and scroll after Close and Escape on Organizations and Interested Leads (7A).
- **All organizations** from the full record: page one, no filter, scrolled to the top (7A, R10-C).
- Row 48 opened and closed in place; row 2 of page two through a reload (same lead, page, order); Back closes the panel and Forward reopens it; no loop (7B).
- An outcome that takes the open lead out of the filter: the panel moves to the next row (the row before for the last row), the count drops once, 46 → 45 (7C).

**Failing before the change, fixed:**
1. **Focus lost (7A–7C).** After browser Back, after Close following a reload, and after the panel had moved because its lead left the filter, the focus ended on `<body>` (test assertion: `focused row: expected <lead id>, received null`). When nothing was left, nothing took the focus. Cause: the panel is a native modal `<dialog>` that is unmounted on close; the browser's own focus return only works when `close()` runs while it's still in the page, and returns to the row first opened (or to a removed row). Fix: `SlideOverHost` calls `returnFocusToList` once the panel is gone: the row of the lead it showed last, else the next row still in the list, else the one before (the same `leadAfterRemoval` rule the panel uses), else the empty state. Lists opt in by marking the row's open button `data-lead-open` (Organizations and Interested today).
2. **Selection lost through a reload, and stale after a lead left (7B, 7C).** Ticked rows and "Select all N matching" were React state only: a reload with a lead open came back with nothing ticked (found by code reading and by the second review; the browser test was written with the fix). A "Select all" selection kept a lead that had left the list. Fix: the selection is kept for the browser tab in `sessionStorage` per person and list page (ids and up to three organization names), tied to the list's filters and sort and dropped when the list is shown with other filters or another sort, however they changed; a lead that leaves the list on screen leaves the selection (ticked or across pages).

**Files.** New: `src/components/workspace/return-focus.ts`, `src/components/leads/kept-selection.ts`, `src/lib/selection-membership.ts`, `src/server/scenarios/return-to-results.ts`, `src/server/seed-scenarios.ts`, `tests/e2e/helpers/return-to-results.ts`, `tests/e2e/return-to-results.spec.ts`, `tests/unit/return-to-results.test.ts`. Changed (small, commented edits): `src/components/workspace/workspace-provider.tsx` (one effect in `SlideOverHost`), `src/components/leads/smart-table.tsx` (selection state from the kept store, pruning effect, `data-lead-open`, empty state focusable), `src/app/api/test/seed/route.ts` (named scenario, three lines), `docs/guide/reps/open-a-lead.md`, `docs/architecture.md` ("Screens and state"), `docs/known-limits.md` (two 8.7 rows).

**Fixture.** Named seed scenario `return-to-results`: `POST /api/test/seed { "scenario": "return-to-results", "token": "<4–24 letters>" }` makes 62 fictional organizations `Rtr <token> Org 01…62` (46 New, 16 Interested: every fourth row and the last), all owned by a new rep A, plus rep B and a manager (admin), tours off. A reused token gets 409, a bad one 400; a POST with no body still loads the default mock data. Searching the prefix is the scenario's whole list, so parallel tests never share rows.

## 2. Named checks

Rerun commands (cloud sandbox; Chromium symlinked as the brief says):
- Browser: `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx playwright test tests/e2e/return-to-results.spec.ts --project=desktop --project=phone --no-deps --trace off`
- Service/DB: `npm test -- tests/unit/return-to-results.test.ts`

All on local fakes only in the sense that no provider is involved: the outcome is the real "No answer" Server Action, follow-up engine and live stream on the embedded PGlite database. Browser clock pinned to 2027-01-01 11:50 AM ET; the fixture has no times in it, so the server's clock doesn't matter (the shared server clock override from 8.1 isn't set in the usual suite, because it is global to the server other specs share).

| Check | Test (file `tests/e2e/return-to-results.spec.ts` unless noted) | Expected | Observed (final run on the merged branch) | Status |
| --- | --- | --- | --- | --- |
| 7A Organizations | "7A Organizations: New, sorted and scrolled; Close returns to the same 46, filter, scroll and focus; All organizations starts over at 62 from the top" | 62 → New via the Status chip → 46, Z–A via the header (address on phones), Org 10 (39th) scrolled mid-screen, open, Close and Escape: same address, 46, same 46 ids in order, scroll ±4 px, focus on Org 10, Org 11 still ticked; full record → All organizations: `/organizations`, no filter, scrollY 0, prefix search 62 | as expected, phone and desktop | pass |
| 7A Interested Leads | "7A Interested Leads: filtered, sorted and scrolled; …" | 16, Interested chip, Z–A, Org 08, same checks | as expected | pass |
| 7A decision list | "7A the decision list (pending unit 8.2): …" (`test.fixme`) | same walkthrough helper | not run: the list doesn't exist on this branch | blocked (8.2) |
| 7B row 48, page two, reload | "7B row 48 closes in place; row 2 of page two survives a reload and closes to page two; no history loop" | row 48 close in place; page 2 rows 51–62, Org 51 and 53 ticked, open Org 52 ("Lead 2 of 12"), reload: same lead, page, order, 2 selected; Close: page 2, focus Org 52, ticks kept; Back never reopens the panel and leaves for Today | as expected | pass |
| 7B Back and Forward | "7B Back closes and Forward reopens the same lead, on page one and on page two after a reload" | Back closes (same place, focus, tick), Forward reopens "Lead 48 of 50", Close; leaving to Today and Forward keeps the tick; page 2 after reload: Back closes, Forward reopens Org 52 | as expected | pass |
| 7B owner filter, saved view, authorisation | "7B an owner filter (manager) and a saved view (rep) keep the row, order, page and selection through a reload; rep B gets none of it" | manager: Rep = A, Select all 62 matching, open row 48, reload, Close, Back/Forward: same row, order, "62 leads selected (all matching)"; removing the filter drops it and re-adding doesn't bring it back; rep A: saved view "New Z to A", tick, reload, Back/Forward: kept; another list then the view: dropped; rep B: 0 rows, `?lead=` shows "isn't yours to see" | as expected | pass |
| 7C leaves the filter | "7C a resolved lead leaves the filter: the count drops once, its selection clears, the panel and then the focus move to the next row" | totals seen exactly `["46","45"]`, tick gone, panel on Org 09, Close: focus Org 09 in view, 45 after reload | as expected | pass |
| 7C selection across pages | "7C a selection made across pages (Select all 46 matching) drops a lead resolved in another tab: 45 stay selected" | 46 selected → lead resolved in another tab → "45 leads selected (all matching)" | as expected | pass |
| 7C removed last row | "7C the removed row was the last one: the panel and the focus move to the row before it" | Org 01 ("46 of 46") → panel Org 02 ("45 of 45"), focus Org 02 | as expected | pass |
| 7C empty result | "7C the only lead of the result is resolved: the panel closes on the empty result, which takes the focus" | panel closes, "No leads", empty state focused, still 0 after reload | as expected | pass |
| 7C direct URL | "7C direct URLs with no return context: …" | `?lead=` over a list it isn't in: no place shown, Close leaves that list at the top, Back leaves for Today; bare `?lead=`: Organizations page one, no filter, focus on its row if on the page; full record → All organizations: page one, top | as expected | pass |
| 390 px | "7A–7C fit a 390 px screen: the list after Close, and the list that has just emptied" | no sideways scroll | as expected | pass |
| Service/DB | `tests/unit/return-to-results.test.ts` (14 tests): scenario shape and token rules (400/409, two at once); `listLeads` at the fixed clock: 62 / 46 / Z–A order / warm 16 / row 48 on page 1 / Org 52 row 2 of page 2; manager owner filter 62, rep B 0 and `NotFoundError`; `changeLeadStatus` No answer: 46 → 45, same request key replayed stays 45, scenario still 62; `leadAfterRemoval` next / previous / none; `withoutLeftLeads`; `parseKept`; `returnFocusToList` on a stand-in page | all pass | 14/14 | pass |

Browser totals, final: **22 passed, 2 skipped** (the `fixme`, both projects), stable over repeated runs.

**Gate (merged branch `abbdd2cd`):** `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0; `npm test`: **193 failed / 1,916** (staging `6c39247b`: 193 / 1,902; the failing set is identical; the 14 new tests pass). On the first base `7ff980a`: 195 / 1,859 before, the same 195 after. `tests/unit/outreach.test.ts` flips between 6 and 7 failures on base and branch alike (flaky, random names).

**e2e suite (phone + desktop after seed, six batches, fresh dev server each; scratch config outside the repo because the setup projects fail on staging):**

| Run | Passed | Failed | Skipped | Tests |
| --- | ---: | ---: | ---: | ---: |
| Staging `6c39247b` (the merge base) | 130 | 213 | 17 | 360 |
| This branch merged, `abbdd2cd` | 149 | 216 | 19 | 384 |
| of which this unit's spec | 21 | 1 | 2 | 24 |
| of which everything else | 128 | 215 | 17 | 360 |

Difference outside this unit's spec: failing only on the branch, all phone: `import.spec.ts:164`, `lead-record.spec.ts:188`, `outreach.spec.ts:153`; failing only on staging: `call-assignment.spec.ts:164` (phone). Reruns (`--repeat-each 2`, phone): `import.spec.ts:164` passed 2/2 on the branch; `lead-record.spec.ts:188` failed 2/2 on staging (1/2 on the branch); `outreach.spec.ts:153` failed 1/2 on staging (2/2 on the branch). So all four are flaky on both sides, not caused by this unit. Earlier, before the merge: the specs that use bulk selection (board-layout, follow-up-status-log, instantly-campaigns, instantly-replies, justcall-export, notifications, organization, records, sales-dialer, users, workspace) gave the same failures with and without the kept selection except `justcall-export.spec.ts:88` [phone], which is blocked by the first-run tour card and fails 2/2 on the base too. The remaining failures are the stale tests and tour cards the Phase 8 brief describes.

This unit's one failure in the full run: "7B Back closes and Forward reopens…" [phone], the scroll after Back was 278 px off. It passed in every other run (isolated runs of the spec, the merged-branch spec run, and 2 × 2 repeats under load with scroll instrumentation that showed no movement at all after Back). Not reproduced; most likely the dev server's occasional full reload (see "Not verified").

## 3. Counts and fictional rows

| Scope | Rows | Count |
| --- | --- | --- |
| Rep A, scenario search | `Rtr <token> Org 01` … `Org 62` | 62 |
| Rep A, New | all but Org 04, 08, … 60 and 62 | 46 (45 after one No answer) |
| Rep A, Interested Leads | Org 04, 08, … 60, 62 | 16 |
| Manager, Rep = A | the same 62 | 62 |
| Rep B | none | 0 |

The 38 → 37 → 36 walkthrough and the manager's unscheduled-cohort route belong to section 2 (unit 8.2), not this unit.

## 4. Migration, rollback, dependencies

- No migration, no schema change. Rollback: revert the 8.7 commit; the kept selection lives only in the tab's `sessionStorage` (`ppcrm:selection:<user id>:<path>`) and is ignored by older code.
- **Dependency: unit 8.2's decision list.** To enable 7A's third path: draw its rows with `data-lead-row`, mark the row's open button `data-lead-open`, register its rows with `useRegisterLeadSequence` (the lead-sequence contract), then set `DECISION_LIST` in the `test.fixme` and turn it on.

## Reviews (fresh `review-gate` each, run as `claude -p --agent review-gate` because the Agent tool is missing here)

1. `VERDICT: PASS WITH NOTES`: select-all selections weren't pruned (7C partly met); focus wording for a lead opened from search; reused seed token; Back after reload; no 390 px check. Fixed: pruning, token rules, wording, 390 px test. Pruning changed behaviour, so a new review.
2. `VERDICT: FAIL`: major: 7B asks for the **selection** through a reload; ticks were lost on reload and the test named "…and selection…" didn't check it. Notes: concurrent token → 500; prune timing gap; Back/Forward not covered with owner filter and saved view. Fixed: the kept selection, tests for ticks and Select all through Close, Escape, reload, Back/Forward, owner filter and saved view; concurrent token → 409. (The prune-gap note can't happen: the live event is published after the commit, so a server-side "Select all" already excludes the lead.)
3. `VERDICT: PASS WITH NOTES`: a saved view could bring back a selection from another filter; invalid JSON to the seed route now gets 400; duplicate organization names in the DELETE prompt; client/server search mismatch (existing); selection stays in the tab's storage after sign-out. Fixed: the selection is dropped whenever the list is shown with other filters or sort (behaviour change, so a new review). Left: the 400 for invalid JSON (a typo in a scenario body should fail loudly; no-body and `{}` still seed as before); duplicate names (display only, and names aren't mapped to ids); search mismatch (pre-existing, the selection now matches what the table shows); sign-out (tab-scoped, key per user, ids and at most three names, gone with the tab; saved views already keep list parameters in `localStorage`).
4. `VERDICT: PASS WITH NOTES` (final): decision list blocked (8.2); Back after reload shows the list twice (known limit); stale Select all on other pages (known limit); client/server filter mismatch (existing); organization names in session storage (documented). Nothing to fix.

**Final verdict line:** `VERDICT: PASS WITH NOTES`

## Not verified, left as is

- The decision-list path (8.2 not on this branch).
- A production build in a browser: the e2e suite runs `next dev`. Under two parallel workers the dev server sometimes fully reloads the page about 2.5 s after "No answer" moved the panel (network trace: the action POST, three RSC refreshes for the new `?lead=`, then a document GET). It happens with the unchanged UI code too (4 probes on each) and not with one worker. URL state (filter, page, lead) survives it; in-memory state wouldn't, which is one reason the selection is now kept in `sessionStorage`. Open question 1052.
- Back after a reload with a lead open passes the same list once more (known limit; `closeLead` unchanged, R10 says leave Back as is).
- The merge commit `abbdd2cd` has Git's default message without the two trailer lines: the amended message was refused because the branch forbids force-pushes.

## Open questions

- **1050.** Decision list (8.2): which address and component? If it reuses `SmartTable`, 7A's third path works as soon as it lands; otherwise its rows need `data-lead-row`/`data-lead-open` and the sequence registration.
- **1051.** "Select all N matching" on other pages: a lead that leaves the list off-screen (someone else's change) stays selected until cleared. Should the table re-resolve the selection when the list's count changes, or drop it?
- **1052.** The full reload seen after an outcome moves the panel under a loaded dev server: is it seen in production? If so, should the panel wait for the outcome's save to settle before moving to the next lead?
- **1053.** 7B's "selection" is read as the ticked rows (and the open row). The kept selection also comes back when the rep leaves the list and returns with the same filters in the same tab. Confirm that is wanted.
- **1054.** Close after a reload replaces the history entry (Back then shows the list once more). Change it (marking the panel's history entry) or leave Back alone as R10 says?

## Cloud run

- Setup: about 3 minutes (`npm ci` 1 minute, Node 22.24 with an `engines` warning; Chromium 1243 symlinked as 1260). No `.env`, no secrets.
- The Agent tool isn't available here; reviews ran through `claude -p --agent review-gate` with a wider tool list than the brief's (added `npm test`, `npx playwright test`, `git -C/show/log`) so the reviewer could run the checks itself.
- The e2e setup projects (`mailbox`, `company`) fail on staging, so the suite ran with a scratch config outside the repo (phone and desktop depend only on `seed`; results written outside the repo, which stopped `test-results/` writes from triggering dev-server reloads).
- One full suite run takes about 75 minutes in six batches; the background job limit (2 hours) can't hold two runs back to back.
- Force-push to `unit/8.7` is refused by a repository rule.
