---
title: Handle an email step
section: reps
order: 60
screens: /today, /sales-inbox
---
An email step is a follow-up email the CRM set for you, such as "Email requested: Send the email within 15 min". The CRM prepares the text. You check it and press Send. Nothing is ever sent without you.

## Steps

1. Find the step on [Today](/today) under **Emails to send**, or on the **Emails due** tab of the [Sales inbox](/sales-inbox). Each row on Emails due says what is owed, for example **Email request**, **Meeting reminder** or **Nurture check-in**, with its owner and its due time in US Eastern. A late one also says how late, in the same words as Today, for example **Overdue · 96 minutes late**.
2. Press **Write email**. If the row also shows **AI draft ready**, the AI has already written the email.
3. The email opens at the bottom of the screen with **Subject** and **Message** filled in:
   - With an **AI draft** tag, the AI wrote it from the call's transcript and the lead's history. Read every word. Fix anything that is wrong.
   - For the meeting emails (the confirmation the day before, the link the morning of, and the two emails after a missed meeting) the AI also uses the meeting's time. The morning-of email carries the Google Meet link. The line next to the tag says which meeting it was written for, in US Eastern, and whether the link is in it.
   - Prefer the standard text? Press **Use the template instead**. **Use the AI draft again** brings the draft back.
4. If a red line says **Replace** followed by something in curly brackets, for example `{meeting_link}`, put the real text in its place. The CRM fills the meeting link by itself when the meeting is on the company calendar.
5. Leave **Mark this step done when the email is sent** ticked.
6. Press **Send**.

## What happens next, by itself

- The email goes out from Hunza Khan, hunza.k@properlypr.com, with Hunza's signature added under your message. You see the signature under the box, but you can't change it.
- The step is marked done and the next step is set, for example "Day 3 call back".
- The email shows on the lead's timeline with your name as the sender. Their reply comes back to the [Sales inbox](/sales-inbox).
- For nurture check-ins, the second email and the meeting emails, the AI drafts from the day before the step is due. So the meeting confirmation can be ready two days before the meeting. The "new times" email after a missed meeting is drafted within a minute or two.
- If the meeting moves while its email step is open, the AI drafts the email again with the new time (up to three drafts for one step).
- An email step has no **Complete** button. Sending the email is what finishes it.
- A **Meeting invitation** row is not an email you write. Its button is **Prepare invite**, which sends the calendar invite. It has no AI draft. See [Book a meeting](book-a-meeting.md).

## If something went wrong

- No **AI draft** tag? JustCall may not have sent the call's transcript yet, or there was no call to draft from. The line above the subject says why. Use the template, or wait a few minutes and open it again.
- The row says **No working email.** Press **Add email** on the row, type the address they gave you and press **Save email**. The email can go straight away. The due time doesn't move, so the step may already be late.
- The row says **Only a published address, not confirmed yet.** The address came from their website. Press **Confirm this address**, check it with them, and press **Confirm and use it**. Or type the address they gave you instead.
- The morning-of draft has no meeting link? The CRM had no Google Meet link for the meeting. Paste it from the calendar invite before you press **Send**.
- Send is refused because of a placeholder? Some text is still in curly brackets. Replace it.
- "hunza.k@properlypr.com is not connected." Nobody can send until it is. Tell an admin.
- The row says **Contact stop**, or the lead is do not email? Nothing can be sent from that row. The line says why. If the phone matches a do-not-call lead, the stop ends once its item on [Review](/review) is resolved (see [Sort out a Review item](sort-out-review.md)). Any other stop only an admin can clear.
