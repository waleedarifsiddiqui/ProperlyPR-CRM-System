# Done rules: small things that make a rep's day easier (unit 3.26)

Written by the orchestrator on 2027-01-01 from the salesperson walkthrough (`docs/reviews/salesperson-walkthrough-2027-01-01.md`, friction 2, 3, 4, 5, 6, 9) and the user's "yes". Everything below is the orchestrator's wording; the file:line references are the walkthrough's. Only the user changes this file.

## Rules

1. **"Complete" on a call step no longer means a silent No answer** (`src/server/follow-up.ts` ~505). A call step offers "No answer" and "They answered → log outcome" (which opens the status box); a hand-made task keeps plain Complete.
2. **Email requested with no email address asks for one.** When Email requested is chosen on a lead with no working email, the status box shows an email field (required to save); wherever the Email button is hidden for lack of an address, "Add email" appears instead (`email-button.tsx` ~47).
3. **The toast says what happened and what is next.** After an outcome: "No answer logged. Next: Day 3 call, Fri 3 PM ET" with "Open step"; no warning wording on a success (`use-lead-actions.ts` ~71). Undo stays where it exists today.
4. **The bell can act.** Each bell row has Call (click-to-call), Email where the step is an email, and Complete / "They answered", like Today's rows (`notification-bell.tsx`).
5. **Call from any row.** A Call icon on list rows, board cards, Nurture rows, Calls rows and Today's lines, using the number already shown; hidden when the lead is do not call or has no phone.
6. **AI draft readiness is visible everywhere.** One label "Write email" for the step's button on Today, the bell, Emails due and the record, with an "AI draft ready" chip when the draft exists; the step's note no longer says "template" when a draft replaced it (`lib/follow-up.ts` ~248, `email-button.tsx` ~68).
7. `all-features.md` rules apply. Each rule is checked on phone and desktop.

## Out of scope
Rule 7 of the walkthrough (Email requested with no email: anything beyond asking for the address); the calendar-connect return (moot after unit 3.19).

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". **R05** governs rule 2 and extends it: each blocked Emails-due row shows the promise type, blocker, owner, original due time and next valid action; after the address is added, Compose email (request) or Prepare invite (meeting) resumes with the original clock; a published address is offered pre-filled and used only once the rep confirms it; the contact stop and the meeting time are rechecked before dispatch; the timer keeps running while blocked; only a confirmed matching action counts as sent; the Email requested and Meeting booked forms ask for the email at logging. See `docs/done/second-walkthrough-runs.md`.
