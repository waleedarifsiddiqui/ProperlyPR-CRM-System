# Done rules: SMS from the CRM (unit 3.8)

Drafted by the orchestrator on 2026-12-31. The user's words: "is there a way we can have everything justcall does in the crm?", "stop opening it", "put justcall units after phase 3"; option labels "The rep's own JustCall number" and "Mark do-not-text, keep calls and email allowed". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Where.** A "Text" button beside Call on the lead record, the slide-over and the dock (the dock accepts any number with the same autocomplete as calls). A text is typed in the CRM and sent through JustCall's SMS API; JustCall is never opened.
2. **From which number.** The rep's own JustCall number, read from JustCall by the rep's sign-in email (as campaigns are, 2.16) and shown on their profile. A rep with no JustCall number sees why and cannot text; admins text from their own number the same way.
3. **Refusals, on the server.** The same gate as calls: do-not-call, paused (`dnc_phone`), Trash and no usable phone refuse the text before JustCall is called; plus **do-not-text** (rule 5). An unassigned lead a rep texts is claimed by that rep (as 2.11 does for calls).
4. **History.** Every text sent and every text received lands on the lead's timeline with the text as written, the number and the time; received texts arrive through JustCall's SMS webhook (verified like the call webhook), matched by number the way calls are; unmatched texts go to Review for admins and the rep. A received text gives the lead's rep a bell notification "<name> texted".
5. **Opt-out.** A received text that is STOP, STOPALL, UNSUBSCRIBE, CANCEL, END or QUIT (alone, any case) marks the lead do-not-text at once: sticky, admin-only clear, the CRM refuses further texts, a timeline row and a bell to the rep. Calls and email stay allowed. "START" or "UNSTOP" from the same number clears the mark with a timeline row.
6. **Nothing automatic.** No text is sent by the CRM on its own (5.5 adds "Send text" steps that the rep sends).
7. **Out of scope.** MMS, group texts, texting from a shared number, Twilio (5.3 absorbed).
8. `all-features.md` rules apply as always.
