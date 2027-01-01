# Cloud brief G

Read by cloud worker G. The orchestrator rewrites this file before each run.

## Status

Unit **8.6: verify suppression beyond the visible stopped state** — section 6 of `docs/done/rep-workflow-fixes.md` (checks **6A–6C**). Branch `unit/8.6` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1040**.

Read `docs/cloud-brief-phase8.md` first (shared rules: tests on, fixed clock, conflict habits, sandbox recipes, PR shape). This file only adds what is specific to 8.6.

## What already exists (read before designing)

- Contact stops and their scope: `src/server/contact-stop.ts`, `do-not-call.ts`, `do-not-email.ts`, `dnc-phone-review.ts`; the user's rules: "dnc should also block calls and export to justcall", grep `docs/done/` for "DNC", "stop", "Nurture", "90".
- Where a stop must bite: outreach queue and workers (`src/server/outreach.ts`, `outreach-removals.ts`, `outreach-removal-queue.ts`, `nurture.ts`, `src/lib/nurture.ts`), JustCall export and suppression sync (`src/server/justcall-export.ts`, `justcall-api.ts`, fake under `src/app/api/test/justcall`), import of a matching restricted destination (`src/server/imports.ts`, `src/lib/org-import.ts`), bulk enrolment (`src/components/leads/bulk-request.ts`, `use-bulk-run.ts`, `src/server/instantly*.ts` — Instantly is on the back burner but its enrolment path still exists), the dialer and first calls (`src/server/call-audience.ts`, `sales-dialer.ts`), email (`src/server/email.ts`, `step-email.ts`).
- Status edits: `src/server/leads.ts` (a normal status edit must not remove a stop).
- `docs/architecture.md`: grep "contact stop", "do-not-call", "suppression", "JustCall export".

## Notes for this unit

- Verify-first: seed the stopped record with an old nurture instruction and a later Not interested status; exercise 6A–6C against the fakes and the real job engine. Change code only where a check fails; where everything holds, the unit is the tests and the evidence.
- 6B's "visible sync issue" after a failed JustCall suppression sync: find where provider failures surface today (grep "sync" in `src/server/justcall*.ts`, the bell feed `src/server/bell-feed.ts`) before adding anything new.
- "Use fake provider request logs to distinguish suppression updates from outreach": the fakes under `src/app/api/test/` record requests; read them in the tests rather than adding new logging unless none exists.
- 8.2 adds a decision list (check it hides stopped records: coordinate through `origin/staging`, not by editing its files), 8.3 and 8.5 touch email eligibility. Marked blocks, new files.

## Out of scope

Sections 1–5 and 7. Instantly features beyond confirming a stop blocks enrolment. Provider traffic.
