# Done rules: inbound calls in the CRM (unit 3.9)

Drafted by the orchestrator on 2026-12-31 from the user's "stop opening it" decision; the shape is the orchestrator's proposal the user accepted ("put justcall units after phase 3"). Only the user changes this file.

## Rules

1. **The card.** When a call rings in the embedded dialer (2.6b), the dock shows a card from the CRM's own records: organization and person, rep, status, last outcome and when, the open follow-up step, the last email or text, with one click to open the record. The card appears before the rep answers and stays through the call.
2. **Unknown numbers.** A number no lead has shows "Not in the CRM" with "Create lead from this call" (2.17's form, number prefilled) and, after the call, the usual unmatched-call Review item.
3. **Several leads on one number.** The card lists them; the rep picks which the call is about, and the call is attached to that lead (as 2.2's attach does).
4. **Do-not-call leads.** The card says so in red; answering is allowed (they called us); the timeline row and the admin Review item of 2.11 are written as today.
5. **After the call.** The disposition from JustCall lands as before; the card offers the status-with-note form so the outcome can be logged without leaving the dock.
6. **Phone.** On a phone the CRM shows the same card as a notification-style banner when the JustCall app reports the call, if the SDK allows; otherwise the lead is found from the Calls section after the call (documented limit).
7. `all-features.md` rules apply as always.
