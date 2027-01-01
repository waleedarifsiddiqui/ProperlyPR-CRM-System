---
title: Read the coaching notes on a call
section: reps
order: 107
screens: /organizations, /calls, /sales-analytics
---
After JustCall sends a call's transcript, the CRM asks Claude to read it and writes coaching notes on that call: a short summary, the objections you heard and how you handled them, which of the call script's qualifying questions you asked, and how much of the call you spoke. Only you and the admins see the notes on your calls.

## Steps

1. Open the lead and scroll to **Calls**, or find the call on [Calls](/calls) and press the organization. On the Calls list, a scored call shows a line like **Coaching: 3 of 4 asked · spoke 62%** under the disposition.
2. Under the call, press **Coaching**. Closed, it already shows how many questions you asked and **You spoke 62% of the time**.
3. Read the summary, then **Objections heard**: each objection and one line on how it was handled.
4. Under **Qualifying questions**, each question of the script is marked asked (✓) or not (–), with a short line from the call. If you ticked the script during the call, **You ticked it** or **You didn't tick it** shows beside each one, so you can compare.
5. The talk share says whether it was worked out from speaking time or, when JustCall sent no timings, from the words spoken. The last line says when the call was scored, in US Eastern.
6. A call you started from the CRM also shows **Coaching: 3 of 4 questions asked · You spoke 62% of the time** under its "Call started" line on the lead's timeline, once scored. The full notes are on the call under **Calls**.
7. For your averages over a week or a month, open [Sales Analytics](/sales-analytics) and slide to the **Coaching** group. See [Read your own numbers](read-your-numbers.md).

## What happens next, by itself

- The notes appear about a minute after JustCall's transcript arrives, which is usually a few minutes after the call. Until then the call says the notes are being made.
- Nothing on the lead changes: no status, task, tag, timeline entry or notification. The notes are only for coaching.
- Only that call's transcript and the script's questions and objection names go to Claude. Phone numbers, email addresses, the organization's name and the names of every contact on the lead are taken out of the transcript first.
- If the call had no script, the notes still have a summary and say **No script for this call**.

## If something went wrong

- No **Coaching** on a call? JustCall hasn't sent the transcript (the call shows **No transcript.**), it was a missed call, or it is another rep's call.
- **Not scored: the transcript is too short to score.** The call had fewer than 20 words, so nothing was sent.
- **Talk share: not known**: the transcript didn't make clear which speaker was you.
- The notes say a question was asked when it wasn't, or the other way round? They are Claude's reading of an automatic transcript and can be wrong. Your own ticks are kept as you made them.
- The notes couldn't be made after three tries? Tell an admin; the CRM doesn't try that call again.
