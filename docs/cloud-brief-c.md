# Cloud brief C

Read by cloud worker C. The orchestrator rewrites this file before each run.

## Status

Unit **8.4: match meeting labels, deadlines and recovery to calendar reality** — section 4 of `docs/done/rep-workflow-fixes.md` (the two "Implement" paragraphs, checks **4A–4C**). Branch `unit/8.4` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1020**.

Read `docs/cloud-brief-phase8.md` first (shared rules: tests on, fixed clock, conflict habits, sandbox recipes, PR shape). This file only adds what is specific to 8.4.

## What already exists (read before designing)

- Meetings: `src/lib/meetings.ts`, `src/server/meetings.ts`, `meeting-facts.ts`, `meeting-views.ts`, `meetings-sync.ts`, `missed-invitations.ts` (the invite deadline and the "Verify outcome / Reschedule" path), `src/components/meetings/{meetings-list,pending-slot,today-meetings,lead-meetings,meeting-parts}.tsx`.
- Calendar: `src/server/google-calendar.ts`, `calendar-connect.ts`, `fake-google-calendar.ts` (the fake the tests drive), the configured host in company settings (`src/server/company-settings.ts`).
- Where the label shows: Today (`today-meetings.tsx`, `today-tasks.tsx`), Organizations / Interested Leads (`src/components/leads/status.tsx`, `follow-up-chip.tsx`, `smart-table.tsx`), Meetings, Sales inbox, the lead panel (`lead-work.tsx`, `obligation-parts.tsx`).
- Reminders and the scheduler: `src/server/jobs.ts`, `job-list.ts`, `notification-jobs.ts`.
- Done rules already governing meetings: grep `docs/done/` for "invite", "15 minutes", "Meeting booked", "no-show"; the R-rules in `docs/done/second-walkthrough-runs.md` win.
- `docs/architecture.md`: grep "Meeting", "invite", "calendar".

## Notes for this unit

- "Keep existing sales status and reporting semantics intact": **Meeting booked** stays a sales status; the four labels are the meeting's state shown beside it. Put the state derivation in one new pure module (for example `src/lib/meeting-state.ts`) and render it from one shared part.
- Deadlines: effective due = earlier of (agreed time + 15-minute policy) and the start; the policy deadline is kept in history. 4B's clock runs (2:30, 2:34, 2:35, 2:36, 3:27 PM ET) use the shared clock override.
- 4C's timeout / retry / duplicate confirmation is against the fake calendar; one event, one invitation, or "Needs verification" when uncertain.
- 8.3 (blocked emails) adds the shared blocker list to the same surfaces; 8.1 reworks Today. Marked blocks, new files, merge `origin/staging` before the PR.

## Out of scope

Sections 1–3 and 5–7. The email-permission blocker itself (8.3): show it, do not redefine it. Provider traffic.
