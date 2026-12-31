# Done rules: log the outcome when the call ends (unit 3.25)

Written by the orchestrator on 2027-01-01 from the salesperson walkthrough (`docs/reviews/salesperson-walkthrough-2027-01-01.md`, friction 1) and the user's "yes" to the orchestrator's list. Hunza (demo 2026-12-31): "nothing should be hard to do, the CRM makes their life so easy." Everything below is the orchestrator's wording. Only the user changes this file.

## Rules

1. **The prompt.** When the dialer dock reports that a call made from the CRM has ended, the dock shows the lead's name and the outcome buttons: No answer, Voicemail, Callback requested (asks the time), Email requested, Meeting booked (asks the time), Not interested, Nurture, Do not call, plus a one-line note box and "Skip". Choosing one does exactly what the status box does (`docs/done/follow-up.md` 1a: the outcome is logged and the track starts), and the prompt closes.
2. **JustCall first.** If JustCall's disposition for that call arrives before the rep answers the prompt, the prompt closes and the disposition's result shows instead; if the rep answers first, a later disposition for the same call does not log a second outcome (the engine's "already counted" rule).
3. **Not in the way.** The prompt sits in the dock, never a modal over the page; Skip (or the next call) dismisses it; a skipped call still shows on the lead's timeline as a call with no outcome, with a "Log outcome" link for later.
4. On a phone the prompt fits the screen with no sideways scroll. `all-features.md` rules apply.

## Out of scope
Calls made inside JustCall's own app (no dock event); inbound calls (unit 3.9).
