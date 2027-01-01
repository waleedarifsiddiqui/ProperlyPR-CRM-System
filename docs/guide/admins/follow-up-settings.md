---
title: Change the follow-up times and email templates
section: admins
order: 40
screens: /settings
---
Two settings shape every follow-up: the times of day when steps are due, and the template text that follow-up emails start from when the AI hasn't drafted them. Both are on [Settings](/settings).

## Steps

1. Open [Settings](/settings) and find **Follow-up times**.
2. Set **First time (ET)** and **Second time (ET)** in US Eastern. They must be at least an hour apart. Press **Save times**.
3. Scroll to **Follow-up email templates**. There is one per email step, for example **The email they asked for** or **Nurture: 30-day check-in**.
4. Open a template and change its **Subject** and **Message**. Use the **Placeholders** beside it to put in the lead's details:
   - `{first_name}`: the contact's first name.
   - `{organization}`: the organization's name.
   - `{agreed_time}`: the agreed time, in the lead's own time zone.
   - `{company_phone}`: the company phone.
   - `{meeting_link}`: the Google Meet link of the meeting on the company calendar at the lead's agreed time. When the CRM has none, it stays for the rep to replace.
5. End the message at its closing, such as "Best,". The signature is added on every email by itself.
6. Press **Save template**. **Undo changes** drops what you typed. **Put back the default** restores the original text after asking.

## What happens next, by itself

- New steps use the new times. Steps already on Today keep the time they had.
- A step is due at the first time on its day. A call "at a new time of day" takes whichever of the two times is further from the last call.
- The AI writes most emails, the meeting emails included. A template is used when the AI has nothing to draft from (no call transcript on the lead), fails, or isn't set up.
- **Meeting booked: the email with the invite** is no longer used. The invite step is done by the calendar invite from the company calendar, which Google writes, and it has no AI draft either. Editing that template changes nothing a lead receives.
- **Interested: next step** and **Try again: reach the decision maker** are due at **First time (ET)** and **Second time (ET)**. Their names and days can't be changed here.
- The rep always reads and edits the email before sending. The CRM never sends a template by itself.

## If something went wrong

- "The two times must be at least an hour apart." Move one of them.
- A placeholder is refused? Check the spelling, for example `{frist_name}`. Only the placeholders listed are allowed.
- Reps say Send is refused? A placeholder with no value, such as `{meeting_link}` when the meeting isn't on the company calendar, stays in the text until they replace it. That's on purpose.
