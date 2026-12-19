# Roadmap

What gets built, in what order. Phases come from `decisions.md`. Each unit is built by one feature-worker, checked against the done rules in `docs/done/`, and passed through the review gate before the next starts. Status: `todo` not started, `doing` in progress, `done` passed review (with the verdict).

## Phase 1: Foundation

| # | Unit | Status |
| --- | --- | --- |
| 1.1 | App scaffold: Next.js, Tailwind, Drizzle + PGlite/Postgres, Vitest, Playwright, `npm run check`, git init, mobile-first app shell with the sidebar sections | done (PASS WITH NOTES, 2026-12-19) |
| 1.2 | Sign-in: Google, properlypr.com only, pending-approval gate, bootstrap admins from `INITIAL_ADMIN_EMAILS` | done (FAIL then PASS WITH NOTES, 2026-12-19) |
| 1.2b | Dynamic workspace (front-end rework): live Today dashboard, pipeline board with drag-to-change-status, command palette, lead slide-over with inline status and timeline, smart data table, live updates without refresh, dark mode; pulls the organizations/leads schema and mock seed forward from 1.4. Rules: `docs/done/dynamic-workspace.md` | done (PASS WITH NOTES x2, 2026-12-19) |
| 1.3 | Admin user management: approve/reject pending users, add/remove users, change role and permissions | done (PASS WITH NOTES, 2026-12-19) |
| 1.4 | Data model + CSV import of organizations: parse the 24-column CSV, normalise phones, match reps by first name, create review items for unmatched reps, missing phones, shared phones and bad rows | doing |
| 1.5 | Organizations list: search, filter by work tab and rep, bulk select, assign rep, Download CSV, organization detail | todo |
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

## Notes from completed units

- 1.1: `agentRules` and `experimental.agentUpgrade` are off in `next.config.ts` so `next dev` doesn't rewrite AGENTS.md and `next build` isn't interrupted; security-upgrade reminders are therefore off. `npm audit` shows 4 moderate dev-only advisories from esbuild inside drizzle-kit 0.31. `tsx` is a devDependency, so production `db:migrate` needs a decision once hosting is chosen. `db:migrate` was not run against a real Postgres (none available).
- 1.2: JWT sessions carry only the user id; role/status are read from `users` on every request. Every data-returning server function must call `requireUser()`/`requireAdmin()` (the layout gate doesn't re-run on client navigation). Session reads need a `<Suspense>` boundary. Run Vitest from PowerShell in `C:\ProperlyPR\CRM` (capital C). Production needs `AUTH_URL` or `AUTH_TRUST_HOST=true`. Unfixed review notes: a disabled user's leftover cookie isn't cleared until they open an app page (cosmetic); a dev-only `instant` log line on pending redirects. 1.3 should cover removing the last admin and an e2e test for a disabled user.
- 1.2b (scope notes for later units, written while building): the full phase 1 schema (`organizations`, `leads`, `lead_status_history` with `kind`, `import_batches`, `review_items`) is in migration `0001_workspace` and the mock seed (1.8) is done, so **1.4** is the CSV import UI and its review rules only. The sample CSV's Status column holds values that aren't call outcomes ("Contact review", "Cold calls", …); the seed treats them as New, and 1.4 needs a decision on how the import maps them. **1.5** is mostly done (search, filters, sort, saved views, bulk status and rep changes, Download CSV of the current filter without do-not-call leads); an organization detail page beyond the slide-over is still open. **1.6** is mostly done (slide-over status change with history, notes, sticky do-not-call, Interested list); setting next step, due date and agreed time from the UI is still open. **1.8** Today and the pipeline board are done. Live updates run on an in-process event bus; production on more than one instance needs the LISTEN/NOTIFY transport described in `docs/architecture.md` (Live updates). Open review notes for 1.5/1.7: the table's "Overdue" filter still matches do-not-call leads that moved to an open status (Today leaves them out); Download CSV stops at 10,000 rows without telling the person; Undo of an accidental "Do not call" keeps the flag (by design, the toast says so) so 1.7 should decide who may clear it.
