---
title: Make a workflow rule
section: admins
order: 35
screens: /settings
---
A workflow rule is a "when … then …" instruction the CRM follows by itself. For example: when a lead's status changes to Interested and it has the tag Hot, notify its rep "Call within the hour", create a task and add the tag Priority. Only admins make rules, in the **Workflow rules** card on [Settings](/settings).

## Steps

1. Open [Settings](/settings) and find the **Workflow rules** card. Press **New rule**.
2. Give it a **Rule name** the team will recognise on a lead's timeline.
3. Under **When**, choose what starts it in **This happens**:
   - **The lead's status changes**, then **To** a status, or **Any status**.
   - **The lead is assigned to a rep**, then **Assigned to** a person, or **Anyone**. This includes leads the lead rotation gives out.
   - **The lead is reopened**: back from Trash, or moved out of Closed for now or Nurture to another status.
4. Under **Only if (optional)**, fill a box only if the rule should apply to some leads: **Work tab is**, **Industry is**, **State is**, **Has tag**. Every box you fill must match. Leave them all empty for every lead.
5. Under **Then**, choose **Action 1**:
   - **Notify in the bell**: pick **Who** (**The lead's rep**, or a person) and write the **Message**.
   - **Create a task**: a **Task title**, **For** whom, **Due in (business days)** and, if you want, a **Time (ET)**.
   - **Add a tag** or **Remove a tag**: pick the **Tag**.
6. Press **Add another action** for more, up to ten. **Remove** takes one out.
7. Read **This rule reads** to check the sentence says what you mean, then press **Create rule**. A new rule is on at once.
8. To change a rule later, press **Edit**. Press **On** to pause it (it then says **Paused**), and **Paused** to turn it back on. **Move up** and **Move down** change the order rules run in. **Delete** asks first.
9. Open **Runs** under a rule to see its latest 20 runs: when, which lead, and what each action did.

## What happens next, by itself

- A rule runs once for each change that matches it, the moment the change is saved, whoever made it: a rep, a bulk change, the lead rotation, JustCall or an import.
- Each action shows on the lead's timeline with the rule's name, like "Rule “Hot leads” added tag Hot".
- A notification appears in the person's bell as "Rule Hot leads: Call within the hour" and opens the lead.
- A task is a normal task. It shows on the lead, on its owner's Today and in the bell. Business days are Monday to Friday, US Eastern; due in 0 days is today, or the next business day on a weekend. With no time, the task is due at the first follow-up time set on Settings; if that time has passed, it is due now.
- Leads in Closed for now or Won are left off Today and the bell, so a task a rule makes on such a lead (for example on "status changes to Won") shows only on the lead's record. The editor says so when you pick one of those statuses.
- The status toast's **Undo** is a status change of its own: it can run rules for the status it puts back, and it doesn't take back the tags, tasks or notifications the first change's rules made.
- Logging the same status again does not run a rule a second time, and a rule's own actions never start another rule.
- Rules never change a status, a rep or do not call, and never send an email or a text.

## If something went wrong

- A rule didn't run? Check it is **On**, that the lead matched every box under **Only if**, and that the change really happened (the status moved, a new rep, a reopen). Then open **Runs**.
- A rule never runs at all? If its **Has tag** names a tag that was deleted, no lead can match: press **Edit** and choose another tag. The same goes for **Assigned to** naming a person who was removed (it shows as "A removed person").
- A run says an action was skipped? Its note says why: the lead had no rep, the person was removed or can't see the lead, the tag was deleted, or the lead already had the tag.
- A rule did something you didn't want? Pause it or delete it. What it already did stays: remove the tag or complete the task by hand on the lead.
- Rules don't look back. A new rule, or one turned back on, only acts on changes made from then on. There are no rules that run at a time of day.
