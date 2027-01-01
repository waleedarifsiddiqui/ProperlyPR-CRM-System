# Cloud brief H

Read by cloud worker H. The orchestrator rewrites this file before each run.

## Status

Unit **8.7: verify the remaining return-to-results path** — section 7 of `docs/done/rep-workflow-fixes.md` (checks **7A–7C**). Branch `unit/8.7` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1050**.

Read `docs/cloud-brief-phase8.md` first (shared rules: tests on, fixed clock, conflict habits, sandbox recipes, PR shape). This file only adds what is specific to 8.7.

## What already exists (read before designing)

- The Organizations list and its drawer: `src/components/leads/smart-table.tsx`, `filter-bar.tsx`, `saved-views.tsx`, `view-switch.tsx`, `pipeline-board.tsx`, `lead-slide-over.tsx`; focus and order: `src/components/workspace/lead-focus.ts`, `lead-sequence.tsx`, `src/lib/lead-sequence.ts`, `recent.ts`; the URL state (`?lead=`, page, sort) — grep "searchParams" in `src/app/(app)/organizations/`.
- The full record route, if one exists: `src/app/(app)/organizations/[id]` (grep), `src/lib/organization-record.ts`, `src/lib/record-sections.ts`; Interested Leads: `src/app/(app)/interested*` (grep "Interested").
- Done rules on return-to-results: grep `docs/done/` for "scroll", "row 48", "return", "Back".
- `docs/architecture.md`: grep "slide-over", "drawer", "return".

## Notes for this unit

- Verify-first: the drawer already preserved order, scroll at row 48 and page two through refresh. Locate the deepest record view that exists today; if only the drawer exists, verify that and document what replaced the historic link (Help page + `docs/known-limits.md` if anything is unmet). Change code only where 7A–7C fail.
- 7A's third entry point is "the new decision list" from 8.2, which is being built at the same time on lane A. Build and test the Organizations and Interested Leads paths first; for the decision list, write the test against the shared sequence helper (`lead-sequence`) so it applies once 8.2 lands, and say in the PR that the third path is pending 8.2.
- 7C's "count drops once, stale selection clears, focus moves" needs service + browser assertions; make the fixture (62 leads, 46 New) a named seed scenario.

## Out of scope

Sections 1–6. Any change to the list's filters or saved views beyond what return-to-results needs. Provider traffic.
