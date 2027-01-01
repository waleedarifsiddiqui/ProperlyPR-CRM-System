# Cloud brief B

Read by cloud worker B. The orchestrator rewrites this file before each run.

## Status

Unit **8.3: give blocked emails one accurate explanation and action** — section 3 of `docs/done/rep-workflow-fixes.md` (the "Implement" paragraph, checks **3A–3C**). Branch `unit/8.3` from `origin/staging` at eff18ea or newer; PR to `staging`; never push `staging` or `master`. Open questions: number from **1010**.

Read `docs/cloud-brief-phase8.md` first (shared rules: tests on, fixed clock, conflict habits, sandbox recipes, PR shape). This file only adds what is specific to 8.3.

## What already exists (read before designing)

- Email permission ("Email allowed = No", contact stops, do-not-email): `src/server/do-not-email.ts`, `src/lib/email.ts`, `src/server/contact-stop.ts`, `src/lib/contacts.ts`, `src/server/lead-contacts.ts`, `src/lib/promote-email.ts` + `src/components/leads/promote-email.tsx` (promoting a published address), `src/components/leads/do-not-email.tsx`.
- Where an email task is shown with its instructions and controls: Today (`src/components/today/today-tasks.tsx`, `src/server/today-work.ts`), Sales inbox → Emails due (`src/components/sales-inbox/emails-due.tsx`, `src/server/sales-inbox.ts`, `src/lib/sales-inbox.ts`), the lead panel (`src/components/leads/lead-work.tsx`, `obligation-parts.tsx`, `lead-tasks.tsx`), tasks (`src/server/tasks.ts`, `src/lib/tasks.ts`), Meetings (`src/components/meetings/*`, `src/server/missed-invitations.ts`).
- Sending and "sent credit": `src/server/email.ts`, `src/server/step-email.ts`, `src/server/email-message.ts`, `src/components/email-composer.tsx`, the sender/mailbox state in `src/server/mailbox-sync.ts`, `src/lib/mailbox.ts`, `src/lib/shared-sender.ts`; the invite path in `src/server/meetings.ts`, `src/server/google-calendar.ts` (fake: `fake-google-calendar.ts`).
- `docs/architecture.md`: grep "Email allowed", "do-not-email", "Emails due", "sent credit", "promote".

## Notes for this unit

- Build the "derive the blocker and allowed actions once" rule as a **new pure module** (for example `src/lib/email-blockers.ts` with a server wrapper) and have each surface call it; change each surface with the smallest edit. 8.1 is reworking Today's header and sections, 8.2 adds a decision list to Today and the panel, 8.4 changes meeting labels in the same surfaces: keep to marked blocks.
- "Adding an address never grants permission" and "require actual send evidence for sent credit" are server-side checks at save and dispatch, not only UI.
- 3C's "queued retry" and "replay" go through the real job engine (`src/server/jobs.ts`, `job-list.ts`) with the fakes; assert zero outbound requests in the fake mail/calendar logs.

## Out of scope

Sections 1, 2 and 4–7. Meeting deadline rules (8.4) beyond showing the meeting-related blockers the section lists. Provider traffic.
