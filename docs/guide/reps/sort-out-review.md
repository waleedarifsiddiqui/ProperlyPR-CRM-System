---
title: Sort out a Review item
section: reps
order: 135
screens: /review
---
[Review](/review) lists records the CRM couldn't sort out by itself, each with a reason: a call whose number is on no lead, a phone number shared with a do-not-call lead, a missing phone, a possible duplicate. Fix the record, then mark the item resolved.

## Steps

1. Open [Review](/review). Pick a reason at the top to see only those items. Each group says what to do about it.
2. For a call that matched no lead, choose one:
   - **Attach to lead**: search the organization the call was with and pick it.
   - **Create lead from this call**: makes a New lead from the number in one press, assigned to you, with the call on it.
   - **Add organization from this call**: opens the form with the phone filled in, so you can add the details.
   - **Wrong number**: nobody there is a lead. Confirm.
3. For a call that matched several leads, pick the organization the call was with, or press **Another organization**.
4. For **Phone matches a do-not-call lead**: check who the number belongs to. If it's the same people, press **Mark do not call**. If not, press **Mark resolved**.
5. For anything else, fix the record first (press **Find in Organizations**, then **Edit details**), then press **Mark resolved**.

## What happens next, by itself

- Attaching a call puts it on the lead and applies JustCall's disposition, as if it had matched by itself.
- Calls, phone checks and duplicate checks look at every contact of a lead, not only its primary: a number that two leads' contacts share matches both and lands here.
- A resolved item leaves the list at once. The organization's record keeps a line saying who resolved it.
- While **Phone matches a do-not-call lead** is open, the CRM won't call, email or export that lead.
- You get a bell notification when a Review item is created on one of your leads.
- Reps see items on their own and unassigned leads, and calls they made or took. Admins see everything.

## If something went wrong

- "An organization assigned to another rep"? The match belongs to someone else. Ask an admin.
- **Possible duplicate organization**: the CRM never merges records by itself. See [Handle a possible duplicate](duplicates.md).
- No usable phone number? Find the number, add it with **Edit details**, then press **Mark resolved**.
