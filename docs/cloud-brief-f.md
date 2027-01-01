# Cloud brief F

Read by cloud worker F. The orchestrator rewrites this file before each run.

## Status

Unit **8.5: verify the outstanding email-reset case and fix any failure** — section 5 of `docs/done/rep-workflow-fixes.md` (checks **5A–5C**). Branch `unit/8.5` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1030**.

Read `docs/cloud-brief-phase8.md` first (shared rules: tests on, fixed clock, conflict habits, sandbox recipes, PR shape). This file only adds what is specific to 8.5.

## What already exists (read before designing)

- The email request ("Email requested" outcome, its 15-minute deadline, the warm list): `src/lib/follow-up.ts`, `src/server/follow-up.ts`, `src/lib/follow-up-view.ts`, `src/server/step-email.ts`, `src/lib/call-outcome.ts`, `src/server/call-outcome.ts`; grep `docs/done/` for "Email requested" and "warm".
- Status edits and reassignment: `src/server/leads.ts`, `src/server/lead-rotation.ts`, `src/app/actions/*` (grep "status", "assign"); what a change back to New does to open steps: grep "reset" in `src/server/follow-up.ts` and `src/server/next-step.ts`.
- Cold eligibility / first calls: `src/server/call-audience.ts`; the inbox and Today surfaces: `src/server/sales-inbox.ts`, `src/server/today-work.ts`; cancellation of a request, if any exists: grep "cancel" in `src/server/follow-up.ts`, `tasks.ts`.
- The scheduler to replay: `src/server/jobs.ts`, `job-list.ts`.
- `docs/architecture.md`: grep "Email requested", "warm list", "reassign".

## Notes for this unit

- This is a verify-first unit: reproduce 5A with synthetic data on the fixed clock (request started Dec 31 1:38 PM ET, due 1:53 PM; status → New and transfer A → B at 2:15 PM; at 3:29 PM one blocked email for B, **96 minutes late**, on Today, Sales inbox, Organizations and Interested Leads). If everything already holds, the unit is the tests plus the evidence; change code only where a check fails.
- 5B's idempotence (same interaction, repeated outcomes, both orders, scheduler twice) is a service/database test; one request, original deadline, current owner.
- 8.3 defines the blocker shown for a missing address; reuse what it lands if it has merged, otherwise show the existing "Add email" path and note the dependency. 8.2 and 8.6 also touch `follow-up.ts`/`obligation.ts`: marked blocks, new files where you can.

## Out of scope

Sections 1–4, 6 and 7. Redefining the blocker wording (8.3). Provider traffic.
