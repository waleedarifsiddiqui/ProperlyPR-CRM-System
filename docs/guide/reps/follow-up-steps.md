---
title: How the follow-up steps work
section: reps
order: 50
screens: /today, /organizations
---
The CRM remembers every follow-up for you. Each outcome you log starts a short list of steps, and each step lands on [Today](/today) on its day. You don't have to keep anything in your head.

## Steps

1. Log the outcome of a call. See [After a call: log what happened](log-a-call.md).
2. Open the lead. The **Follow-up** section shows the steps: done ones, the one **Due next**, the ones **To come**, and how it ends (**Then:**).
3. On the day, do the step from [Today](/today) or from the lead: call, send the email, or send the meeting invite.
4. Log what happened. That moves the lead to the next step.

What each outcome starts. Day 1 is the day you logged it, in US Eastern. Every calendar day counts, Sundays too.

| Outcome | The steps | If nobody answers in the end |
| --- | --- | --- |
| No answer or Voicemail | Day 3 call at a new time of day, Day 6 call at a new time of day | Closed for now |
| Callback requested | Call at the agreed time, Day 3 call again, Day 6 final call | Nurture |
| Email requested | Send the email within 15 min, Day 3 call back, email again right after if that call is missed, Day 5 final call | Nurture |
| Meeting booked | Send the calendar invite within 15 min (by the meeting's start if that is sooner), email to confirm the day before, call then email the link the morning of | The meeting is Hunza's |
| Missed meeting | Call after 5 min, email new times after 15 min, call the next day, Day 3 email, Day 7 final call | Nurture |
| Not interested | First check-in after 90 days, then every 90 days | Never ends |
| Nurture | Call and email after 30 days, after 60 days, then every 90 days | Never ends |

Two outcomes under **More** set one next step instead of a list:

- **Interested** sets **Interested: next step**, a call on the next weekday to agree the next step and book the meeting.
- **Not connected** (a gatekeeper answered) sets **Try again: reach the decision maker**, a call two weekdays later.

## What happens next, by itself

- Only one step is open at a time. The next one is created when you log or complete the one before.
- Email steps open with an AI draft when the lead has a call transcript, the meeting emails included. See [Handle an email step](email-step.md). The Meeting booked invite is the one exception: the calendar invite does that step.
- Step times come from the two times an admin sets, for example 11:00 AM and 3:00 PM US Eastern. "A new time of day" means the other of the two.
- You get a bell notification when a step is due.
- When the lead replies by email, the steps pause until you choose **Resume** or **End the track**. See [When a lead replies](when-a-lead-replies.md).
- A call step has **No answer** and **They answered → log outcome** instead of Complete. An email step is finished by sending its email, and the invite step by sending the calendar invite with **Prepare invite** (see [Book a meeting](book-a-meeting.md)).
- **Interested**, **Won**, **Do not call** and **Closed for now** stop the list. So does moving the lead to Trash. **Meeting booked** replaces whatever was running.
- At the end of a list the CRM moves the lead by itself, to **Closed for now** or **Nurture**, and says so on the timeline as **CRM (automatic)**.

## If something went wrong

- The step is due at a bad time? Press **Reschedule** on it. See [Move a step or task to another time](reschedule.md).
- The Follow-up section says **No follow-up running; log an outcome to start one.** Nothing was logged yet, or the last list ended. Log an outcome.
- A Closed for now lead called back? Log the new outcome. It starts a new list.
- You can't delete or skip a step. Only an admin can delete one, and that stops the whole list.
