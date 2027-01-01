---
title: Handle an email step
section: reps
order: 60
screens: /today, /sales-inbox
---
An email step is a follow-up email the CRM set for you, such as "Email requested: Send the email within 15 min". The CRM prepares the text. You check it and press Send. Nothing is ever sent without you.

## Steps

1. Find the step on [Today](/today) under **Emails to send**, or on the **Emails due** tab of the [Sales inbox](/sales-inbox).
2. Press **Write email**. When the AI has written the email, the step shows **AI draft ready**.
3. The email opens at the bottom of the screen with **Subject** and **Message** filled in:
   - With an **AI draft** tag, the AI wrote it from the call's transcript and the lead's history. Read every word. Fix anything that is wrong.
   - For the meeting emails (the confirmation the day before, the link the morning of, and the two emails after a missed meeting) the AI also uses the meeting's time. The morning-of email carries the Google Meet link. The line next to the tag says which meeting it was written for, in US Eastern, and whether the link is in it.
   - Prefer the standard text? Press **Use the template instead**. **Use the AI draft again** brings the draft back.
4. If **Placeholders to replace** shows, replace each one in the text, for example `{meeting_link}` with the real meeting link. The CRM fills the link by itself when the meeting is on the company calendar.
5. Leave **Mark this step done when the email is sent** ticked.
6. Press **Send**.

## What happens next, by itself

- The email goes out from Hunza Khan, hunza.k@properlypr.com, with Hunza's signature added under your message. You see the signature under the box, but you can't change it.
- The step is marked done and the next step is set, for example "Day 3 call back".
- The email shows on the lead's timeline with your name as the sender. Their reply comes back to the [Sales inbox](/sales-inbox).
- For nurture check-ins, the second email and the meeting emails, the AI drafts from the day before the step is due. So the meeting confirmation can be ready two days before the meeting. The "new times" email after a missed meeting is drafted within a minute or two.
- If the meeting moves while its email step is open, the AI drafts the email again with the new time (up to three drafts for one step).

## If something went wrong

- No **AI draft** tag? JustCall may not have sent the call's transcript yet, or there was no call to draft from. The line above the subject says why. Use the template, or wait a few minutes and open it again.
- The row says **No working email.** Press **Add email**, then add the address with **Edit details** on the lead.
- The morning-of draft has no meeting link? The CRM had no Google Meet link for the meeting. Paste it from the calendar invite before you press **Send**.
- Send is refused because of a placeholder? Some text is still in curly brackets. Replace it.
- "hunza.k@properlypr.com is not connected." Nobody can send until it is. Tell an admin.
- The lead is do not email or do not call? Then there is no Email button. The step can't be sent.
