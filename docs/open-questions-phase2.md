# Open questions for the user: end of Phase 2

Kept by the orchestrator, to go through with the user when Phase 2 (2, 2b, 2c) is finished (user, 2026-12-21: "keep a list of all questions for me to check when stage 2 is finished"). Every item has a default already built; nothing waits on an answer. Answers go to `docs/decisions.md`, and anything that needs code becomes a unit.

## A. Behaviour to decide

1. **Inbound calls claim leads (2.11).** An answered incoming call from an unassigned lead claims it for the rep who answered. The rule said "a rep calling". Keep, or outgoing calls only?
2. **Resolve note on "Calls with do-not-call leads" (2.11).** When an admin resolves the item, the timeline note is readable by the lead's rep, so the rep can tell such an item existed. Keep, or hide the note from reps?
3. **Shared JustCall contact (2.12).** When a blocked lead shares its JustCall contact with a lead still being called, the contact is kept and the blocked lead's timeline names the other organization, even if the rep can't open it. Keep, or hide the name?
4. **"Use as working email" on a do-not-email lead (2.13).** The button shows and the server refuses with the reason. Keep, or hide it there?
5. **CSV re-import (1.4).** Re-importing a Download CSV adds a second copy of any organization with neither EIN nor domain. Accept, or should name alone match when both are empty?
6. **Edit details and unsubscribed addresses (2.13).** Edit accepts a working email that has unsubscribed (sending to it is still refused). Refuse it in Edit too?

## B. Workers' judgement calls: confirm or change

7. JustCall timeline rows are authored "JustCall", with "disposition 'X' set by <rep>" in the text. (2.1)
8. Attaching an unmatched call to a lead applies its disposition. (2.2)
9. Do-not-call rows stay in the CSV download with contact details blanked. (2.3)
10. A `dnc_phone` Review item keeps the other lead paused until a person resolves it, even if the do-not-call lead is later cleared or trashed. (2.3c)
11. JustCall export uses `across_team: true`, so contacts are visible to the whole team. (2.4)
12. The dialer dock loads on every desktop page and starts collapsed; one dialer per open tab. (2.6b)
13. N8N may fill empty fields on any organization; rep, status, work tab and Email allowed are refused. (2.5)
14. Instantly: one "all events" subscription; "Meeting booked" followed by a "Not interested" label stays Meeting booked with a note; an unsubscribe for an address no lead has is still removed from Instantly's campaigns. (2.7)
15. Add to campaign uses `/leads/add`; an address matching another lead's published email counts as unsubscribed; the Interested page's bulk bar has the button. (2.8)
16. Single emails: the message body isn't stored in the CRM (it's in the rep's Sent folder); rotating `AUTH_SECRET` makes everyone reconnect Google. (2.10)
17. Instantly replies: sent from the mailbox that received the reply; HTML stored, never rendered; conversations capped at 200 emails. (2.9)
18. Calls claim only when a call first matches a lead; pending or disabled users' calls never claim. (2.11)
19. "Check Instantly" cooldown is per person and lead; a failed Instantly read counts; "Mark do not call" is a red outlined button, not filled. (2.13)
20. Automatic removal: label "CRM (automatic)"; Instantly removal only from campaigns the CRM added the lead to; removal goes ahead on the last attempt even if replies couldn't be read. (2.12)

## C. Real-world checks (staging or production)

21. JustCall webhook on production: register the URL in JustCall, make a call, set a disposition; also shows a call claiming an unassigned lead (2.11).
22. Dialer dock: microphone permission, JustCall allowing the frame, whether a call starts or only pre-fills, sign-in surviving a reload. (2.6b)
23. Export notes: on 16 CRESCENT AVENUE INC press Update in JustCall twice; at most one new note on contact 205074. (2.4c)
24. Instantly add: the lead's fields and custom variables as they appear in Instantly. (2.8)
25. Instantly replies, staging steps 1–7: does the reply show once or twice (settles the `email_id` question); does the CRM's reply land in the same thread and in Unibox. (2.9)
26. Automatic removal, staging steps 1–5: does deleting a JustCall contact remove it for every agent; then press the back-fill once per environment. (2.12)

Added after this list was started:

27. **JustCall's own keypad (2.14).** The dock's number field checks every number before calling, but the keypad inside JustCall's own frame doesn't, so a rep can still dial a do-not-call number there (an admin gets a Review item afterwards). Accept, or ask JustCall / hide their keypad if their SDK allows it?
28. **Tablet width with both panels open (2.14).** Between 640 and 1023 px the email panel covers the dialer when both are open; minimising the email shows the dialer. Accept, or have opening one minimise the other?
29. **Typed numbers and addresses of another rep's lead (2.14).** The dock refuses them ("That number belongs to a lead assigned to another rep.") without naming the lead. Keep, or allow the call and log it?
30. **Dock details to confirm (2.14):** US 10-digit numbers only; a number or address that also belongs to a trashed lead is refused; an address that is only a published candidate is refused; keys C (call) and E (email); "My calls and emails" under Settings, admins see everyone's.
31. Real-world check: the dock on staging, seven steps in `docs/deployment.md` ("Always-on dock"): phone hand-off to the JustCall app on iPhone and Android, a call and an email from Today, a refused do-not-call number.
