---
title: How JustCall works with the CRM
section: admins
order: 50
screens: /calls, /review
---
Every call made or taken in JustCall comes into the CRM by itself and lands on its lead. The disposition a rep picks in JustCall can move the lead's status. This page says what syncs and what to check.

## Steps

1. Calls: open [Calls](/calls). Admins see every call. Use **Match** to find calls that matched no lead, and **Missed** for missed calls.
2. Dispositions: reps pick one in JustCall at the end of a call. The CRM reads them like this:

   | JustCall disposition | Status in the CRM |
   | --- | --- |
   | No Answer | No answer |
   | Voicemail Left | Voicemail |
   | Callback Requested | Callback requested |
   | Connected - Follow-Up, Email Requested | Email requested |
   | Interested / Qualified | Interested |
   | Appointment Booked | Meeting booked |
   | Not Interested, Disqualified | Not interested |
   | Wrong / Bad Number | Not connected, and a Review item |
   | DNC Request | Do not call |
   | Call | No change, a timeline note only |

3. Sort out calls that matched no lead on [Review](/review), like the reps do. See [Sort out a Review item](../reps/sort-out-review.md).

## What happens next, by itself

- A call shows on its lead a minute or so after it ends. The recording, JustCall's AI notes and the transcript follow when JustCall sends them.
- A disposition moves the status and starts the follow-up, exactly as if the rep had logged it in the CRM. If the rep already logged an outcome for that call in the CRM, the rep's outcome wins and JustCall only adds a note.
- A call whose number is on no lead, or on several, goes to Review for admins and the rep who made it. A missed incoming call from an unknown number goes to Calls under **Missed**, not to Review.
- A call with a do-not-call lead (dialled by hand in JustCall, or the lead calling us) creates an admin-only Review item.

## If something went wrong

- Calls don't arrive at all? The JustCall webhook may be down. Check with whoever set up JustCall that it still posts to the CRM.
- Calls from a Sales Dialer campaign land on Review? Those contacts were loaded in JustCall directly. See [Import a Sales Dialer campaign's contacts](campaign-import.md).
- A disposition wasn't applied? The CRM only knows the codes in the table and a few common wordings. Anything else is kept on the call with no status change.
