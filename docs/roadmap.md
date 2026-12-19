# Roadmap

What gets built, in what order. Phases come from `decisions.md`. Each unit is built by one feature-worker, checked against the done rules in `docs/done/`, and passed through the review gate before the next starts. Status: `todo` not started, `doing` in progress, `done` passed review (with the verdict).

## Phase 1: Foundation

| # | Unit | Status |
| --- | --- | --- |
| 1.1 | App scaffold: Next.js, Tailwind, Drizzle + PGlite/Postgres, Vitest, Playwright, `npm run check`, git init, mobile-first app shell with the sidebar sections | done (PASS WITH NOTES, 2026-12-19) |
| 1.2 | Sign-in: Google, properlypr.com only, pending-approval gate, bootstrap admins from `INITIAL_ADMIN_EMAILS` | done (FAIL then PASS WITH NOTES, 2026-12-19) |
| 1.2b | Dynamic workspace (front-end rework): live Today dashboard, pipeline board with drag-to-change-status, command palette, lead slide-over with inline status and timeline, smart data table, live updates without refresh, dark mode; pulls the organizations/leads schema and mock seed forward from 1.4. Rules: `docs/done/dynamic-workspace.md` | done (PASS WITH NOTES x2, 2026-12-19) |
| 1.3 | Admin user management: approve/reject pending users, add/remove users, change role and permissions | done (PASS WITH NOTES, 2026-12-19) |
| 1.4 | Data model + CSV import of organizations: parse the 24-column CSV, normalise phones, match reps by first name, create review items for unmatched reps, missing phones, shared phones and bad rows | done (PASS WITH NOTES, PASS WITH NOTES, FAIL, PASS WITH NOTES, 2026-12-19) |
| 1.5 | Organizations list: search, filter by work tab and rep, bulk select, assign rep, Download CSV, organization detail | doing |
| 1.6 | Lead record: manual status change with history, do-not-call, notes; Interested leads list | todo |
| 1.7 | Review, Do Not Call and Trash sections (soft delete and restore) | todo |
| 1.8 | Today and pipeline view; mock data seed | todo |
| 1.9 | Push to GitHub (only when the user asks) | todo |

## Phase 2: JustCall

| # | Unit | Status |
| --- | --- | --- |
| 2.1 | JustCall webhook: verify, match phone to lead, update status, status history, live update without refresh | todo |
| 2.2 | Unmatched and multi-match calls listed in Review for admins and reps | todo |
| 2.3 | Calls tab; transcripts, AI notes and recordings on the lead | todo |
| 2.4 | Export to JustCall (refused for do-not-call leads, done rule 5) | todo |
| 2.5 | Secure N8N endpoint for pushing notes | todo |

## Phase 3: Reporting

| # | Unit | Status |
| --- | --- | --- |
| 3.1 | Overview | todo |
| 3.2 | Sales Analytics | todo |
| 3.3 | Forecast | todo |

## Phase 4: Messaging

| # | Unit | Status |
| --- | --- | --- |
| 4.1 | Emails due and Sales inbox | todo |
| 4.2 | Email from the lead record with history (provider: open question) | todo |
| 4.3 | Twilio SMS from the lead record with history | todo |

## Later

Meetings, Nurture (follow-up after ~90 days), Sales Dialer (calls refused for do-not-call leads, done rule 5).

## Open questions for the user

- Email sending provider (phase 4).
- CSV import (1.4): a row whose Revenue value can't be read is skipped as invalid (stricter than the brief). Keep, or import the row with Revenue left empty?
- CSV import (1.4): re-importing a Download CSV into the same CRM adds a second copy of any organization that has neither EIN nor domain, because the dedupe rule is "same EIN, or same name and domain". Acceptable, or should name alone match when both EIN and domain are empty?

## Unit timings

Kept by the orchestrator for every unit (user request, 2026-12-19). Time is the worker's wall-clock from spawn to final report, including its review gate(s).

| Unit | Time | Reviews | Worker tokens | Tool calls |
| --- | --- | --- | --- | --- |
| 1.1 App scaffold | 25 min | 1 (PASS WITH NOTES) | 210k | 147 |
| 1.2 Sign-in | 35 min | 2 (FAIL, PASS WITH NOTES) | 275k | 158 |
| 1.2b Dynamic workspace | 84 min | 2 (PASS WITH NOTES x2) | 266k | 374 |
| 1.3 Admin user management | 32 min | 1 (PASS WITH NOTES) | 341k | 214 |
| 1.4 CSV import | 75 min | 4 (PASS WITH NOTES, PASS WITH NOTES, FAIL, PASS WITH NOTES) | 147k | 286 |
| Phase 1 so far | 4 h 11 min | 10 | 1.24M | 1,179 |

## Notes from completed units

- 1.1: `agentRules` and `experimental.agentUpgrade` are off in `next.config.ts` so `next dev` doesn't rewrite AGENTS.md and `next build` isn't interrupted; security-upgrade reminders are therefore off. `npm audit` shows 4 moderate dev-only advisories from esbuild inside drizzle-kit 0.31. `tsx` is a devDependency, so production `db:migrate` needs a decision once hosting is chosen. `db:migrate` was not run against a real Postgres (none available).
- 1.2: JWT sessions carry only the user id; role/status are read from `users` on every request. Every data-returning server function must call `requireUser()`/`requireAdmin()` (the layout gate doesn't re-run on client navigation). Session reads need a `<Suspense>` boundary. Run Vitest from PowerShell in `C:\ProperlyPR\CRM` (capital C). Production needs `AUTH_URL` or `AUTH_TRUST_HOST=true`. Unfixed review notes: a disabled user's leftover cookie isn't cleared until they open an app page (cosmetic); a dev-only `instant` log line on pending redirects. 1.3 should cover removing the last admin and an e2e test for a disabled user.
- 1.2b (scope notes for later units, written while building): the full phase 1 schema (`organizations`, `leads`, `lead_status_history` with `kind`, `import_batches`, `review_items`) is in migration `0001_workspace` and the mock seed (1.8) is done, so **1.4** is the CSV import UI and its review rules only. The sample CSV's Status column holds values that aren't call outcomes ("Contact review", "Cold calls", …); the seed treats them as New, and 1.4 needs a decision on how the import maps them. **1.5** is mostly done (search, filters, sort, saved views, bulk status and rep changes, Download CSV of the current filter without do-not-call leads); an organization detail page beyond the slide-over is still open. **1.6** is mostly done (slide-over status change with history, notes, sticky do-not-call, Interested list); setting next step, due date and agreed time from the UI is still open. **1.8** Today and the pipeline board are done. Live updates run on an in-process event bus; production on more than one instance needs the LISTEN/NOTIFY transport described in `docs/architecture.md` (Live updates). Open review notes for 1.5/1.7: the table's "Overdue" filter still matches do-not-call leads that moved to an open status (Today leaves them out); Download CSV stops at 10,000 rows without telling the person; Undo of an accidental "Do not call" keeps the flag (by design, the toast says so) so 1.7 should decide who may clear it.
- 1.3: unfixed review notes: no pending-user count on the phone Menu button; every `users.changed` event refreshes the admin pages; `listTeam` shows pending users to reps (1.5 should filter the rep filter to approved users).
- 1.4: import at `/organizations/import` (admins only, `POST /api/imports?step=preview|import`, 10 MB cap, UTF-8 with Windows-1252 fallback). Every imported lead starts as New; the file's Status is kept in `leads.importedStatus` ("Status in CSV"). Dedupe: same EIN, or same name and domain; a match only fills empty fields and never clears do-not-call. A Status/Work tab containing "do not call", "don't call", "no call-back"/"no callback" or "DNC" sets `doNotCall`. Migration `0003_import`. Organizations has an admin-only "Import" batch chip (`?batch=<id>`). First real `/review` (grouped by reason, Mark resolved for admins and the assigned rep). New shared write `applyLeadChangeInTx` in `src/server/leads.ts`. Unfixed review notes: two rows matching one CRM organization by different keys count as `updated: 2` and may duplicate a Review item; re-import of existing organizations takes several queries each (5,000 existing rows 5–19 s on PGlite; untested on networked Postgres); a no-op re-import still records an empty batch; a stray `"` in an unquoted cell blocks the file (message explains); cosmetic preview wording; merged rows drop differing data and update previews show the file's values; an import that assigns an existing lead doesn't send `lead.hidden`, so another rep's open tab may keep a stale row. Not verified: real Postgres (advisory lock, `FOR UPDATE`, speed) and a real Excel Windows-1252 file. For later units: search treats any 3 digits as a phone match, so e2e name suffixes must be letters only; the seed now includes the six sample organizations, so importing the sample file updates them; the batch chip reads "Imported Dec 19, 2:02 PM ET"; **1.7** extends `src/server/review.ts` and `src/components/review/review-list.tsx` (item `details` carry `batchId`, `fileName`, `line`, `doNotCall`, `doNotCallMarked`); two flaky e2e tests outside this unit (`workspace.spec.ts` phone "Move to" and command palette at :248) fail occasionally on hydration timing.
