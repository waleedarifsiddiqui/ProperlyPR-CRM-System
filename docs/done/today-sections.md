# Done rules: Today in sections, with an overdue count (unit 3.14)

Written by the orchestrator on 2027-01-01 from the management demo of 2026-12-31 (Hunza Khan) and the user's "yes to everything else, have these being worked on asap". Quoted words are Hunza's or the user's; the rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **The question Today answers.** Hunza: "How do I know everybody that I have to call today for the first time and all my follow ups?"; "I have to call somebody. How do I know who to call today, who to follow up with today, who to email today?" The user (in the demo): "divided into… these are the people that are new and these are the people that are in follow ups". *Orchestrator's wording:* Today is split into sections, each with its count in the heading, in this order: **Overdue** (every step, task, email and callback past its time), **Calls to make today** (follow-up call steps and callbacks due today), **Emails to send today** (email steps due today, the same rows the Sales inbox's Emails due tab shows), **New leads to call** (leads visible to the rep that nobody has ever called or logged an outcome on; no due date, as Hunza asked: "it should have no due date… because it's new"), **Meetings today**, then **Later this week**. An empty section says so in one line.
2. **The overdue count.** Hunza: "it'd be nice to have a count of how many overdue there are." *Orchestrator's wording:* the Overdue section's count is also shown at the top of Today and on the sidebar's Today entry, live, like the bell's badge; an admin's Today shows the count per rep when filtered by rep.
3. **One tap to act.** From every row a rep can open the lead (slide-over), call (click-to-call), or open the compose panel for an email step, without leaving Today; completing or rescheduling a step is done on the row, as now.
4. **Nothing new is computed:** the sections are views over the steps, tasks, meetings and leads that already exist; no new jobs or tables.
5. `all-features.md` rules apply.

## Out of scope
The Overview page (4.2), analytics (4.3), new follow-up logic.

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". **R09** governs the order and scope: Today defaults to the signed-in rep's own work in this order: missed agreed times, upcoming agreed times, emails to send, follow-up calls, first calls; each row with organization, contact, phone, what is owed, Eastern due time, Call and the R08 outcome buttons; managers and admins get Everyone; "Changed today" leaves the rep's Today. Rule 2 (the overdue count in headings and on the sidebar) stands. Membership and counts come from Run 2's shared rule and **R02** (Due today includes late work; a meeting is never counted as a call). See `docs/done/second-walkthrough-runs.md`.
