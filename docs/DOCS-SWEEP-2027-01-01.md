# Docs sweep, 2027-01-01 (run-docs-sweep)

A consistency sweep of `docs/architecture.md`, `docs/deployment.md`, `docs/known-limits.md` and `docs/api.md` against the code on `staging` at f3fdb2e (branch base 24d47d1), after the day's units and the renumbering of their migrations to 0064-0069. Docs only; nothing under `src/` changed.

Line numbers are "before → after": before is the file on `origin/staging` (24d47d1), after is the file on this branch.

## What the code says (the sources of truth used)

- Migrations: `drizzle/meta/_journal.json` (70 entries, `0000_init` … `0069_call_scores`) and `drizzle/*.sql` (the same 70 names). 0064 `ai_meeting_drafts`, 0065 `call_scripts`, 0066 `several_contacts`, 0067 `lead_source`, 0068 `google_sheets`, 0069 `call_scores`.
- Scheduled jobs: `SCHEDULED_JOBS` in `src/server/job-list.ts`, 14 jobs: `mailbox.poll`, `ai_draft.make`, `call_score.make`, `notifications.lead_overdue`, `notifications.step_due`, `notifications.overdue_digest`, `meetings.sync`, `notifications.cleanup`, `files.purge`, `exports.build`, `exports.purge`, `webhooks.deliver`, `api.purge`, `sheets.live_report`.
- Audit actions: `AUDIT_ACTIONS` in `src/lib/audit.ts`, 158 actions in nine groups; target types from each `audit()` call in `src/server/` and `src/app/api/`.

## 1. Migration numbers

- `src/db/schema.ts`: every migration-number comment already matches the journal (3.10 `0066`, 4.3b `0067`, 6.5 `0068`, 3.13 `0064`, 3.11 `0065_call_scripts`, 4.6 `0069_call_scores` with "`0061` on the unit branch"). No change.
- architecture.md 196 → 196: the **leads** bullet said "Unit 4.3b (migration `0066`)"; the journal and the Lead source section (1316 → 1321) say `0067_lead_source`. Fixed to `0067`, and the 3.10 columns (`doNotCallContactId`, the mirrored person fields) added with migration `0066`.
- architecture.md 243-245 → 243-249 (the Migrations list under "Data model"): the 3.13, 3.11 and 4.6 entries named their branch files by full name; now "numbered `0057` / `0060` / `0061` on the unit branch". Entries added, in order, for `0066_several_contacts`, `0067_lead_source` and `0068_google_sheets`, which were missing. A new bullet lists all 70 migrations in journal order with their unit, so the list is complete.
- architecture.md 815 → 819, 1608 → 1613, 1624 → 1629, 1896 → 1939: branch file names in the 3.13, 3.11, 4.6 and 6.5 sections reworded the same way ("numbered `0057` on the unit branch", "`0057`, then `0060` on the unit branch", "numbered `0061` on the unit branch", "numbered `0066` on the unit branch").
- known-limits.md 333 → 333: the 3.13/3.11 renumbering row named the branch files by full name; reworded. New row 334 for 4.6's renumbering (branch `0061` → `0069_call_scores` at the batch 9 merge), which architecture.md and deployment.md recorded and known-limits.md did not (see contradiction C5).
- deployment.md: `0068_google_sheets` (711 → 732) and `0069_call_scores` (732 → 753) were already right.
- Grep for `0057_ai_meeting`, `0060_call_scripts`, `0061_call_scores`, `0066_lead_source`, `0066_google_sheets` outside `.git`, `node_modules` and `.next`: only `docs/cloud-brief-c.md` (the brief that lists the patterns) and this file.

## 2. Scheduled jobs

- architecture.md 1498 → 1502 ("The registry"): `sheets.live_report` was missing from the list. Added, plus the full list of 14 names in the registry's order. New bullet 1511 "6.5." (the job, its lease, and that `exports.build` also builds Sheet exports since 6.5).
- deployment.md had no list of the jobs, only one mention per unit section (and none for 6.4's and 6.2's jobs). New section "Scheduled jobs (in-app timer)", 195-214: all 14 jobs with their Settings label, cadence and unit, from `job-list.ts` (intervals from `ai-draft.ts`, `call-scoring.ts`, `meetings-sync.ts`, `live-sheet.ts`, `job-list.ts`).
- The per-unit mentions already matched the code: `mailbox.poll` 50 s, `ai_draft.make` and `call_score.make` 30 s with a 10-minute lease, `meetings.sync` 2 minutes, `sheets.live_report` 15 minutes with a 5-minute lease, the 3.2b jobs.

## 3. Audit coverage table

- architecture.md "Actions and coverage", new lines 1833-1868 (an intro line, then the table at 1835-1868): every action in `AUDIT_ACTIONS` once, with the group the Action filter uses and the record type its writer gives it. Checked with a script: 158 actions, each listed once, each in its `audit.ts` group.
- `lead.changed` (the fallback `leadAuditAction` returns for a timeline kind with no action of its own) was in the code and in no row of the write-site table; it is in the new table. Every other action was already named in the write-site table, and that table names no action the code no longer writes. The write-site table is unchanged.
- architecture.md 1888 → 1930 (Full export, "Audit"): said the export's `user_events` rows would be "in 6.3's audit log later". 6.3 is on staging and writes `export.full_*` rows; fixed.

## 4. Stale statements fixed

- Call opening JustCall's own window: architecture.md 1185 → 1189 and 1212 → 1216 (Click-to-call intro and "What it can't know"); deployment.md 258 → 279, 267 → 288, 273 → 294 (Click-to-call intro, "On a computer", check step 2) and 751 → 772 (Known limits). Since 3.33 every phone button on a computer dials in the dock; the only window is the dock's "Open JustCall in a window" link (`openJustCallWindow`, `src/components/dialer/dialer-dock.tsx`).
- Dock choice "on next load": architecture.md 1223 → 1227 and known-limits.md 218 → 218. The choice is read through `useSyncExternalStore(subscribeOff, readOff)`, so another tab picks it up the next time its dock renders (at the latest on its next load), and since 3.33 a phone button turns the dock back on in that tab (`DockStore.wake()`).
- Help only at /help: architecture.md 1760 → 1765 (Help page, "Navigation") now points to 3.34's Help button on every top bar and 6.5's live Sheet link in the Help header (`getLiveSheetLink` in `src/app/(app)/help/page.tsx`).
- A lead has one contact: architecture.md 196 → 196 (leads bullet: the person fields mirror the primary contact since 3.10) and 344 → 348 (Search: since 3.10 the server search also matches any contact's name, email and phone, `filtersFor` with `contactMatchesPattern` / `leadPhoneContains`). The same bullet claimed search matched the work tab; neither `filtersFor` (`src/server/leads.ts`) nor `matchesQuery` (`src/lib/lead-query.ts`) reads it, so that was removed.
- Exports only to a zip: architecture.md 1888 → 1931 (Full export): new bullet saying the export can also go to a Google Sheet (`data_exports.target`, `buildSheetExport`). api.md 83 → 83: `lead.created` is also sent for leads from a Google Sheet import (`sheets-import.ts` → `importOrganizations` → `webhookLeadsCreatedInTx`).
- One model everywhere (`claude-opus-5-5`): architecture.md 781 → 785, 795 → 799, 825 → 829, 1630 → 1635; deployment.md 509 → 530, 730 → 751; known-limits.md 413-414 → 414-415, 418 → 419. Each still says what the code does today (`AI_DRAFT_MODEL = "claude-opus-5-5"`, `src/lib/ai-draft.ts`, used by the drafts and by call scoring) and adds "see unit 3.37, `docs/done/ai-models.md`" (the unit's done rules; `docs/roadmap.md` has no row for 3.37 yet) instead of guessing the new models.

## 5. Contradictions between the files, resolved to the code

| # | Said | Code | Resolved |
| --- | --- | --- | --- |
| C1 | known-limits.md 218 and architecture.md 1223: other tabs follow the dock's off choice "on their next load"; architecture.md 1235 (3.33): the stored choice "is read at a tab's next render" | `useSyncExternalStore(subscribeOff, readOff, …)` in `dialer-dock.tsx` re-reads `localStorage` on every render; only the in-tab event is subscribed | Both now say "the next time their dock renders (at the latest on their next load)" (known-limits.md 218, architecture.md 1227). The code comment above `subscribeOff` still says "when they next load" (open question 963) |
| C2 | deployment.md 258, 267, 273 and 751: Call on a computer opens JustCall's web dialer in a small window; architecture.md 1233-1238 (3.33): never on a computer | `CallButton` → `DockStore.wake()` / `callFromButton`; the only `window.open` to JustCall is `openJustCallWindow` behind the dock's link | deployment.md now says the dock (279, 288, 294, 772) |
| C3 | deployment.md 703: **Send to Google Sheet** "beside every Download CSV"; architecture.md 1901 → 1944: leads, calls, analytics, analytics_source, forecast | `SendToSheet` is used in `smart-table.tsx`, `calls-list.tsx`, `sales-analytics/page.tsx`, `source-conversion-table.tsx`, `forecast/page.tsx`, and on the Full export card; not on the audit log's Download CSV | deployment.md 724 lists the screens and says the audit log has none |
| C4 | architecture.md 196: 4.3b's migration `0066`; architecture.md 1316 and the journal: `0067_lead_source` | `drizzle/0067_lead_source.sql` | `0067` (architecture.md 196) |
| C5 | architecture.md 245 and deployment.md 732: 4.6's migration was `0061` on its branch and became `0069` at the batch 9 merge; known-limits.md had renumbering rows for every earlier batch but none for this one | `drizzle/0069_call_scores.sql`; `0061` on staging is `0061_history_kind_workflow_rule` | New known-limits.md row 334, in the same form as the other renumbering rows |
| C6 | architecture.md 1888 (Full export, "Audit"): the export's rows appear "in 6.3's audit log later"; architecture.md 1792 (audit table): `data-export.ts` writes `export.full_requested` / `_made` / `_downloaded` / `_purged` | `audit()` calls in `src/server/data-export.ts` (586, 858, 961, 1016) | architecture.md 1930 says they are written |

## Not changed (checked)

- api.md: resources, filters, statuses (`src/lib/status-values.ts` still has `requested_more_info`), rate limits, events and signing match `src/server/public-api*.ts`, `src/lib/public-api-types.ts` and `src/server/webhooks.ts`. Only the `lead.created` trigger list changed.
- The write-site rows of the audit coverage table, the per-unit job descriptions in deployment.md, and the 3.10, 4.3b, 6.5, 4.6, 3.11, 3.13, 3.33 and 3.34 sections of architecture.md apart from the lines above.
- The Help guide (`docs/guide/`), roadmap, decisions, open-questions files and done rules: out of scope.

## Open questions

960. `src/server/job-list.ts`: the `exports.build` job's description on Settings still says "every table as CSV in a zip", but since 6.5 the same job also builds a full export aimed at a Google Sheet. `src/` was out of scope here; should a code unit reword it?
961. deployment.md 288 still has 2.6's tip that reps using JustCall's desktop app can turn on "Open desktop apps via your CRM" so JustCall hands web-dialer calls to the desktop app. Since 3.33 a computer never opens the web dialer from a Call button (only the dock's "Open JustCall in a window" link does). Does the tip still apply to anything, or should it go? It can't be checked without a JustCall login.
962. Search since 3.10: the server's list search (`filtersFor`) matches any contact's name, email and phone, but the browser's `matchesQuery` (used by the board and by live updates to an open list) reads only the lead's own (primary) fields. A lead found by a secondary contact's name could drop out of an open table or board when a live change for it arrives. Intended, or a gap for a code unit?
963. The comment above `subscribeOff` in `src/components/dialer/dialer-dock.tsx` says other tabs pick up the dock's off choice "when they next load", but the `useSyncExternalStore` snapshot is re-read on every render. The docs now describe what the code does (next render, at the latest next load). Is next-render the intended behaviour, and should the comment be updated by a code unit?
964. deployment.md's header still says "Last updated 2026-12-19", and most sections keep "check it on staging" steps although staging was removed on 2026-12-23 (the "Where it runs" note says to use localhost). Left as it is because it is outside this sweep's five items. Should the header date be refreshed?
965. The Help guide pages (lane B) may have the same stale statements fixed here (Call opening JustCall's window, the dock's off choice, one contact per lead, one AI model). Not checked, because `docs/guide/` was out of scope.
