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
| 1.5 | Organizations list: search, filter by work tab and rep, bulk select, assign rep, Download CSV, organization detail. Also carries the 1.4 decision: a row with an unreadable Revenue is imported with revenue blank | done (FAIL then PASS WITH NOTES, 2026-12-19) |
| 1.6 | Lead record: edit next step / due date / agreed time / work tab, status change with a note, "Mark do not call" from the record, Interested list; rep permissions decided 2026-12-19 (CSV import for reps, edit own + unassigned, "Assign to me"); root-cause fix for the flaky phone board test | done (PASS WITH NOTES, 2026-12-19) |
| 1.7 | Review, Do Not Call and Trash sections (soft delete and restore), plus "Add organization" by hand. Permissions (decisions.md, 2026-12-19): reps delete single records they can edit and restore their own deletions; admins bulk delete and restore anything; clearing do-not-call is admin-only | done (PASS WITH NOTES, 2026-12-19) |
| 1.8 | Today and pipeline view; mock data seed | todo |
| 1.9 | Push to GitHub (only when the user asks) | todo |
| 1.10 | Live updates across server instances: Postgres LISTEN/NOTIFY transport for the event bus (needed on Vercel before real use; `docs/architecture.md`, Live updates) | todo |

## Phase 2: JustCall

| # | Unit | Status |
| --- | --- | --- |
| 2.1 | JustCall webhook: verify, match phone to lead, update status, status history, live update without refresh | todo |
| 2.2 | Unmatched and multi-match calls listed in Review for admins and reps | todo |
| 2.3 | Calls tab; transcripts, AI notes and recordings on the lead | todo |
| 2.4 | Export to JustCall (refused for do-not-call leads, done rule 5) | todo |
| 2.5 | Secure N8N endpoint for pushing notes | todo |
| 2.6 | Click-to-call / Sales Dialer from the record and Today through JustCall (refused for do-not-call leads, done rule 5); moved up from Later | todo |

## Phase 3: Daily work (added 2026-12-19 from the CRM feature comparison, `docs/crm-feature-gap.md`)

| # | Unit | Status |
| --- | --- | --- |
| 3.1 | Tasks and reminders: a task list per rep (call back, send info, custom), due dates, overdue on Today, in-app notification bell; email reminders once phase 5 picks a provider | todo |
| 3.2 | Notifications: lead assigned to you, mention, overdue follow-up, review item on your lead; in-app first, email/push later | todo |
| 3.3 | Lead assignment rules: round-robin and by work tab/industry, applied on import and to unassigned leads; admins configure, reps see the result | todo |
| 3.4 | Duplicate detection and merge for records added or edited by hand (admins merge, done rule: do-not-call survives a merge); tags/labels on organizations | todo |
| 3.5 | Comments with @mentions on a record, with a notification to the mentioned user | todo |
| 3.6 | Files and attachments on a record (storage provider: open question) | todo |

## Phase 4: Reporting

| # | Unit | Status |
| --- | --- | --- |
| 4.1 | Deal value, expected close date and probability on the lead, so reporting and forecast have numbers to work with | todo |
| 4.2 | Overview | todo |
| 4.3 | Sales Analytics: pipeline conversion, activity per rep (calls, outcomes, talk time from phase 2) | todo |
| 4.4 | Forecast (uses 4.1) | todo |
| 4.5 | Goals / quotas per rep and team, leaderboard | todo |

## Phase 5: Messaging

| # | Unit | Status |
| --- | --- | --- |
| 5.1 | Emails due and Sales inbox | todo |
| 5.2 | Email from the lead record with history, templates and snippets (provider: open question) | todo |
| 5.3 | Twilio SMS from the lead record with history | todo |
| 5.4 | Two-way Gmail sync (replies land on the record) and open/click tracking | todo |
| 5.5 | Sequences / cadences: multi-step follow-up across email, SMS and call tasks that stop on reply; absorbs Nurture (~90-day follow-up); refused for do-not-call leads (done rules 2 and 5) | todo |
| 5.6 | Meetings: Google Calendar sync and booking links; meetings on the record and Today | todo |

## Phase 6: Platform

| # | Unit | Status |
| --- | --- | --- |
| 6.1 | Workflow rules: when X happens, do Y (create task, change status, notify, assign) | todo |
| 6.2 | Outbound webhooks and a public API so N8N and other tools can react to CRM changes | todo |
| 6.3 | Global audit log: who changed what, searchable by admins | todo |
| 6.4 | Full data export (everything, not one list) | todo |

## Later

Lead scoring / AI prioritisation, web forms for inbound leads, custom fields and custom statuses, native mobile app with push, power/predictive dialer (JustCall provides these; the CRM would only export lists).

Ordering note: phases 3–6 are the orchestrator's suggested order (2026-12-19). Phase numbering before this date: Reporting was phase 3 and Messaging phase 4; `decisions.md` still says "phase 4" for the email provider question, which is now phase 5. The user can reorder; 3.1 and 3.2 could be pulled forward after phase 2 if reminders matter more than reporting.

## Open questions for the user

- Email sending provider (phase 5).
- File storage provider for attachments (3.6).
- Whether to pull 3.1 Tasks/reminders and 3.2 Notifications forward, ahead of phase 2 JustCall.
- CSV import (1.4): re-importing a Download CSV into the same CRM adds a second copy of any organization that has neither EIN nor domain, because the dedupe rule is "same EIN, or same name and domain". Acceptable, or should name alone match when both EIN and domain are empty?

Answered: unreadable Revenue → import the row with revenue blank (2026-12-19, see `decisions.md`; implemented in 1.5).

## Notes from completed units

- 1.1: `agentRules` and `experimental.agentUpgrade` are off in `next.config.ts` so `next dev` doesn't rewrite AGENTS.md and `next build` isn't interrupted; security-upgrade reminders are therefore off. `npm audit` shows 4 moderate dev-only advisories from esbuild inside drizzle-kit 0.31. `tsx` is a devDependency, so production `db:migrate` needs a decision once hosting is chosen. `db:migrate` was not run against a real Postgres (none available).
- 1.2: JWT sessions carry only the user id; role/status are read from `users` on every request. Every data-returning server function must call `requireUser()`/`requireAdmin()` (the layout gate doesn't re-run on client navigation). Session reads need a `<Suspense>` boundary. Run Vitest from PowerShell in `C:\ProperlyPR\CRM` (capital C). Production needs `AUTH_URL` or `AUTH_TRUST_HOST=true`. Unfixed review notes: a disabled user's leftover cookie isn't cleared until they open an app page (cosmetic); a dev-only `instant` log line on pending redirects. 1.3 should cover removing the last admin and an e2e test for a disabled user.
- 1.2b (scope notes for later units, written while building): the full phase 1 schema (`organizations`, `leads`, `lead_status_history` with `kind`, `import_batches`, `review_items`) is in migration `0001_workspace` and the mock seed (1.8) is done, so **1.4** is the CSV import UI and its review rules only. The sample CSV's Status column holds values that aren't call outcomes ("Contact review", "Cold calls", …); the seed treats them as New, and 1.4 needs a decision on how the import maps them. **1.5** is mostly done (search, filters, sort, saved views, bulk status and rep changes, Download CSV of the current filter without do-not-call leads); an organization detail page beyond the slide-over is still open. **1.6** is mostly done (slide-over status change with history, notes, sticky do-not-call, Interested list); setting next step, due date and agreed time from the UI is still open. **1.8** Today and the pipeline board are done. Live updates run on an in-process event bus; production on more than one instance needs the LISTEN/NOTIFY transport described in `docs/architecture.md` (Live updates). Open review notes for 1.5/1.7: the table's "Overdue" filter still matches do-not-call leads that moved to an open status (Today leaves them out); Download CSV stops at 10,000 rows without telling the person; Undo of an accidental "Do not call" keeps the flag (by design, the toast says so) so 1.7 should decide who may clear it.
- 1.3: unfixed review notes: no pending-user count on the phone Menu button; every `users.changed` event refreshes the admin pages; `listTeam` shows pending users to reps (1.5 should filter the rep filter to approved users).
- 1.4: import at `/organizations/import` (admins only, `POST /api/imports?step=preview|import`, 10 MB cap, UTF-8 with Windows-1252 fallback). Every imported lead starts as New; the file's Status is kept in `leads.importedStatus` ("Status in CSV"). Dedupe: same EIN, or same name and domain; a match only fills empty fields and never clears do-not-call. A Status/Work tab containing "do not call", "don't call", "no call-back"/"no callback" or "DNC" sets `doNotCall`. Migration `0003_import`. Organizations has an admin-only "Import" batch chip (`?batch=<id>`). First real `/review` (grouped by reason, Mark resolved for admins and the assigned rep). New shared write `applyLeadChangeInTx` in `src/server/leads.ts`. Unfixed review notes: two rows matching one CRM organization by different keys count as `updated: 2` and may duplicate a Review item; re-import of existing organizations takes several queries each (5,000 existing rows 5–19 s on PGlite; untested on networked Postgres); a no-op re-import still records an empty batch; a stray `"` in an unquoted cell blocks the file (message explains); cosmetic preview wording; merged rows drop differing data and update previews show the file's values. Not verified: real Postgres (advisory lock, `FOR UPDATE`, speed) and a real Excel Windows-1252 file. For later units: search treats any 3 digits as a phone match, so e2e name suffixes must be letters only; the seed now includes the six sample organizations, so importing the sample file updates them; the batch chip reads "Imported Dec 19, 2:02 PM ET"; **1.7** extends `src/server/review.ts` and `src/components/review/review-list.tsx` (item `details` carry `batchId`, `fileName`, `line`, `doNotCall`, `doNotCallMarked`); two flaky e2e tests outside this unit (`workspace.spec.ts` phone "Move to" and command palette at :248) fail occasionally on hydration timing.
- 1.5: organization record at `/organizations/[id]` (from the table "Full record", board "Record" and slide-over "Open full record"), all 24 CSV fields, shared status control, Do not call Yes/No row, notes, timeline, open review items, import batch (admins). Admins and the assigned rep edit organization and contact fields through `src/app/actions/organizations.ts` → `src/server/organizations.ts` (server-side permission check, validation, changed fields only, "Edited …" timeline line with new `history_kind` value `edit`, migration `0004_organization_edit`). Lock order is now lead before organization everywhere (edit, import, assign). Rep filter, bulk Assign rep and the palette's People list show approved users only. Overdue excludes do-not-call leads in the table, board and Download CSV. Download CSV keeps the 10,000 cap but labels "first 10,000 of N rows" and sends `X-Total-Rows`, `X-Row-Count`, `X-Row-Limit`, `X-Truncated`, counted and fetched in one read-only snapshot. Bulk assign and import now publish `lead.hidden` so a rep who lost a lead sees its row/card vanish live; the open record shows "No longer yours to see" (kept per tab; a fresh load shows plain not-found). Unreadable Revenue imports as empty (user decision). Unfixed review notes: edits can create duplicate names/EINs or a shared phone without a review item (only the import flags those); editing an organization with no lead doesn't update other open copies live; a hydration-mismatch warning on `/today` in the pending-approvals count appeared in the e2e browser log (outside this unit, not confirmed as new); a lead in Trash whose organization isn't would show "no lead yet" (can't happen until 1.7). Not verified: real Postgres (`ALTER TYPE … ADD VALUE`, lock order, snapshot export), the over-10,000 label at phone width in a browser, a fresh reload after "No longer yours to see" in a browser. The `workspace.spec.ts:172` phone "Move to" test fails about 1 in 5 runs (column select reset before the board finishes loading); still open, outside this unit.
- 1.6: shared `LeadWork` form (`src/components/leads/lead-work.tsx`, validation in `src/lib/lead-work.ts`) saves next step, due date, agreed time (ET in, UTC stored) and work tab via `updateLeadWork` → `writeLeadChange`; one `edit` history row per save. Status change with a note stores the note on the `status_change` row; drag-and-drop stays single-step. "Mark do not call" sets status + flag in one change; the flag cannot be cleared anywhere (1.7 decides admins). Interested list = Interested + Meeting booked only (Requested more info and Email requested left out; see `src/lib/statuses.ts`). Rep CSV import: `requireUser` on preview/import/batch list; rows for other reps' organizations get nothing but do-not-call (`applyLeadChangeInTx(..., { doNotCallOnly: true })`), counts `otherReps`/`assignedToOthers`, reps see only their own batches. `canEditOrganization` and `canEditLeadWork` now equal `canEditLead` (own + unassigned). `canClaimLead`/`claimLead`: unassigned leads only, publishes `lead.hidden` to other reps. Flaky tests: board column select `disabled={!hydrated}`; palette test name letters-only. Unfixed review notes: a rep's import assigns existing unassigned organizations to the rep the file names without "Can assign reps" (follows the user's 2026-12-19 decision); a rep's preview reveals that an organization exists in the CRM (no name or fields). Not verified: real Postgres; a concurrent claim during an import (would fail the import with 403). Pre-existing, outside the unit: hydration mismatch on `/today` caused by the live store overlaying newer lead copies during hydration (likely fix: skip the overlay while the store is at version 0); the e2e stub sign-in renames users to their address local part, so tests must create their own reps via `/api/test/users`. Not done (optional in brief): "Add a note" affordance after drag-and-drop.
- 1.7: Trash: "Move to Trash" (inline confirmation) on the organization record and the lead slide-over; admin bulk "Move to Trash" in the Organizations and Interested bulk bars with Undo; `/trash` lists deleted organizations (status, do-not-call mark, rep, who moved it and when) with Restore. Server (`src/server/trash.ts`): reps trash one organization they can edit and restore only their own deletions; bulk trash and bulk restore are admin-only; `trashed`/`restored` history rows; `lead.hidden` to everyone on trash, `lead.changed` on restore; trashed rows leave every list, Today, Interested, Review and Download CSV; restore keeps status, flag and history; lock order leads then organization. Do Not Call page (`/do-not-call`, `src/server/do-not-call.ts`): reps see own + unassigned flagged leads, admins all; marked when/by whom/why from the history row with new `lead_status_history.marks_do_not_call` (migration `0005_trash_dnc` backfills it); contacts are plain text, no tel:/mailto:; only admins clear the flag, reason required, status goes to New unless already open, `dnc_cleared` history row; the role check is repeated inside `applyLeadChangeInTx({ clearDoNotCall })`. Add organization (`/organizations/new`): every approved user; rep defaults to the person adding, admins / "Can assign reps" pick anyone or nobody (server-checked); creates organization + lead at New + "Added by" timeline entry; warns but does not block on EIN, name+domain or phone matches (another rep's match shows no name). Review: filter chips by reason (`?reason=`) with counts; reps never see other reps' organization names; items of trashed leads hidden. Interested list now shows Interested, Requested more info, Email requested and Meeting booked (`INTERESTED_STATUSES`, user decision 2026-12-19). New columns `deleted_by_id` on organizations and leads; new `history_kind` values `trashed`, `restored`, `dnc_cleared`. Tests: `tests/unit/records.test.ts` (28), `tests/e2e/records.spec.ts` (6 x 2 projects); 379 unit tests, 115 e2e passed / 4 skipped. **Open decision for the user (reviewer note 1, unfixed):** a hand-added lead whose phone matches a do-not-call lead gets a warning only, no `duplicate_phone` Review item, and the warning does not say the match is do-not-call; must be settled before the dialer (2.6) or JustCall export. Choices made by the worker to confirm: Not interested goes to New when do-not-call is cleared; a rep without "Can assign reps" cannot add an organization as unassigned; bulk restore is admin-only; hand-added organizations create no Review items. Not verified: migration 0005 on real Postgres (`ALTER TYPE ... ADD VALUE` in a transaction; the backfill uses no new enum value), multi-instance live updates.
