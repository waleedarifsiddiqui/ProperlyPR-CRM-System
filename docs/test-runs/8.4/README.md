# Unit 8.4 test evidence (rep-workflow-fixes.md section 4)

Cloud lane C, branch `unit/8.4`, base `7ff980a` (docs-only on top of `eff18ea`). Run 2027-01-01 17:10 to 20:40 UTC in the cloud sandbox (Node 22.24, Chromium 1243 linked as 1260). Only fakes: the fake Google Calendar (`src/server/fake-google-calendar.ts` via `tests/helpers/fake-calendar.ts` and `/api/test/google`); no provider traffic, no secrets.

## Named checks

| Check | Test | Rerun | Status |
| --- | --- | --- | --- |
| 4A rep walkthrough | `tests/e2e/rep-workflow/meeting-state-84.spec.ts` › "4A: a 3:30 PM slot …" (desktop project; phone-sized pages opened inside for the sideways-scroll checks) | see "Browser" below | pass (`e2e-meeting-state-84-final.txt`, screenshots `screenshots/4a-*.png`) |
| 4B five-minute notice | unit `meeting-calendar-84.test.ts` › "4B: logged at 2:30 PM for 2:35 PM" (4B-1, 4B-2 ×3 runs, 4B-3); browser › "4B: logged at 2:30 PM …" | `npm test -- tests/unit/meeting-calendar-84.test.ts` | pass (`unit-4b-4c.txt`, `e2e-meeting-state-84-final.txt`, `screenshots/4b-*.png`) |
| 4C recovery and retry | unit `meeting-calendar-84.test.ts` › "4C: …" (4C-1 … 4C-7, 4C-4b) | same | pass (`unit-4b-4c.txt`) |
| derivation | unit `meeting-state.test.ts` | `npm test -- tests/unit/meeting-state.test.ts` | pass |

## Browser

The repo's `playwright.config.ts` on this base makes the phone and desktop projects depend on the `mailbox`/`company` setup projects, which fail on 3.23 wording, so (as `docs/test-runs/2027-01-01-4ab4199.md` did) a scratch config kept out of the repo runs them after `seed` only. Its text is `pw-phone-desktop.config.ts.txt` (save it as a `.ts` file outside the repo):

    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx playwright test -c <scratch config> --project phone --project desktop --trace off tests/e2e/rep-workflow/meeting-state-84.spec.ts

On a config with unit 8.1's isolated `rep-workflow` project (staging after 8.1): `E2E_REP_WORKFLOW=1 npx playwright test tests/e2e/rep-workflow/meeting-state-84.spec.ts`. The spec moves the server clock and connects the company calendar, so it runs in its own invocation; it puts both back at the end.

## Suites: base vs after

- Unit (`npm test`): base 195 failed / 1,859; after 195 failed / 1,885 (+26 new tests, all passing). The failing test names are identical (`unit-baseline-failures-7ff980a.txt`).
- e2e phone + desktop, 6 batches of spec files, fresh server each: base 127 passed / 210 failed / 17 skipped of 354 (`e2e-baseline-7ff980a.tsv`); after the same 127 / 210 / 17 of 354 (`e2e-after.tsv`). Two tests swapped: `users.spec.ts:321` [desktop] failed on base and passed after; `workspace.spec.ts:365` [desktop] failed after (the first-run tour card made `getByRole("dialog")` match two elements) and passed on its rerun, so flaky. Plus the new spec: 2 passed (phone project skips it by design).
- Lint, typecheck, `PGLITE_DATA_DIR=memory:// npm run build`: exit 0.

## After merging origin/staging 6c39247 (8.1 and 8.3)

8.4's own blocker list was removed: an owed invite's blockers are 8.3's one list (`deriveEmailBlock`, `EmailBlockNotice`), shown beside 8.4's state. The spec now checks 8.3's notice (`[data-email-blocker="no_email"]`, `[data-email-blocker="calendar"]`) and runs on Tuesday, January 5 (an explicit override of the default clock), because the rep-workflow specs share one server and 8.1's 1B counts the whole team's January 1 work exactly.

- `E2E_REP_WORKFLOW=1 npx playwright test tests/e2e/rep-workflow/`: 8 passed (8.4's 4A and 4B, 8.1's repro, 1A, 1B, 1C ×2, 1D); `e2e-rep-workflow-after-merge.txt`.
- 8.3's `tests/e2e/blocked-emails.spec.ts` with the repo config (its setup projects pass on staging): 12 passed (3A, 3B, 3C on phone and desktop, plus setup and teardown).
- Unit: 8.4 (25), 8.1 `today-overdue` (12), 8.3 `blocked-emails` (10) and `email-blockers` (21) pass. Full `npm test`: 193 failed / 1,927; no failing test name that wasn't failing on the 7ff980a baseline (2 of those now pass).
- Lint, typecheck, build: exit 0.
