# Cloud brief A

Read by cloud worker A. The orchestrator rewrites this file before each run.

## Status

Unit **8.2: turn the 38 unscheduled leads into a list a rep can work** — section 2 of `docs/done/rep-workflow-fixes.md` (implementation points 1–6, checks **2A–2F**). Branch `unit/8.2` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1000**.

Read `docs/cloud-brief-phase8.md` first: it holds the rules shared by every Phase 8 lane (tests on, the fixed clock, conflict habits, the sandbox recipes, the PR shape). This file only adds what is specific to 8.2.

## What already exists (read before designing)

- Overview → "Leads without a next step": `src/lib/overview.ts`, `src/server/overview.ts`, `src/components/overview/follow-up-block.tsx`; the list it opens is the Organizations table with a filter from `src/lib/lead-query.ts` (`noNextStep` or similar — grep "no next step") rendered by `src/components/leads/filter-bar.tsx`, `smart-table.tsx`, `saved-views.tsx` (saved views are how a "shareable filter" is stored today; reuse them).
- What counts as an obligation: `src/lib/obligation.ts`, `src/server/obligation.ts`, `src/server/next-step.ts`, `src/server/follow-up.ts`, `src/lib/follow-up.ts`; "Never called" / first calls: `src/server/call-audience.ts`, `src/server/sales-dialer*.ts`; the Review queue with the unmatched calls: `src/server/review.ts`, `src/server/call-review.ts`.
- Scheduling a follow-up, assigning, closing with a reason: `src/components/leads/lead-follow-up.tsx`, `reschedule-task.tsx`, `outcome-buttons.tsx`, `use-lead-actions.ts`, `src/app/actions/*` (grep "assign", "outcome"); the outcome rules in `src/lib/call-outcome.ts` and `docs/done/*` (grep "Not interested", "Nurture").
- Today: `src/components/today/today-view.tsx` (8.1 is reworking it now — add "My leads needing a decision" as a **new component file** and mount it with one line), `src/server/today-work.ts`.
- Keyboard order / "Save and next": `src/components/workspace/lead-sequence.tsx`, `lead-focus.ts`, `src/lib/lead-sequence.ts`.
- Time zones and the lead's local time: `src/lib/time.ts`, `src/lib/lead-zone.ts`.
- `docs/architecture.md`: grep "No next step", "Overview", "saved view", "Never called".

## Notes for this unit

- The 49-row fixture (38 / 3 / 2 / 2 / 1 / 3) plus 13 controls is a **new named seed scenario**, deterministic, with the IDs the report quotes. Assign 20 of the 38 to rep A and 18 to rep B as 2A says.
- "Previously called · Nothing scheduled" is a reason a lead shows in the list, derived from call history, not a new lead status. Nothing in this unit changes a lead's status, schedules anything, or dials anything on its own (Working rules and point 6).
- Point 6's read-only preview can be a saved view plus a counted group on the dashboard; say in the PR which route or view a manager uses.
- 8.3 (blocked emails), 8.5 (email-reset) and 8.6 (suppression) are being built at the same time and touch `obligation.ts`, `follow-up.ts` and the lead panel. Keep your edits there to additions in a marked block; if you need a new helper, put it in `src/lib/decision-list.ts` / `src/server/decision-list.ts` (or similar new files).

## Out of scope

Sections 1 and 3–7. Any write to live data. Changing Today's overdue header (8.1). Provider traffic.
