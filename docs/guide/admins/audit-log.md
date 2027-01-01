---
title: See who changed what (audit log)
section: admins
order: 135
screens: /audit
---
The [Audit log](/audit) lists every change made through the CRM, newest first: who made it, what changed, on which record, the values before and after, and when. It is kept forever. Only admins can open it; reps don't see it in the menu, and the page answers "not found" for them. Each lead's own timeline is still on its record; the audit log is the view across the whole CRM.

## Steps

1. Open **Audit log** at the foot of the menu (after **Settings**).
2. Each row shows **When (ET)**, **Who**, **What** and the **Record**. A record that still exists is a link: a lead, task, comment, file or meeting opens its organization; an API key or a webhook opens its Settings page, and a workflow rule or a call script opens Settings.
3. Press **Before and after** (or **Details**) under a row to see the values that changed, anything else kept with it, and where it came from.
4. Narrow the list with the chips:
   - **Person**: anyone on the team, or a system source such as **JustCall (system)** or **Follow-up tracks (system)**.
   - **Record**: the kind of record (Lead, Organization, Task, User, Settings, ...).
   - **Action**: a whole group (for example **All: Users and sign-ins**) or one action.
   - **Date**: days in US Eastern time.
   - The search box finds records by name, and actions by what the list calls them (for example "Changed status" or "Signed in").
5. Under a row, **All changes to this record** shows that record's history only. Press the **Only: …** chip to go back to every record.
6. Press **Older** at the bottom for the next 50 rows, and **Newest** to come back to the top.
7. Press **Download CSV** for the rows of the current filter, newest first, at most 10,000 in one file. Times in the file are US Eastern.

## What happens next, by itself

- Every change adds its row at the moment it is saved, in the same step: if a change fails, it leaves no row.
- The CRM's own changes are listed too, named as a system: JustCall's call events, Instantly, N8N, emails that arrive, Google Calendar, the lead assignment rules, the follow-up tracks (including a lead's follow-up paused because the lead replied), the CRM's automatic removals, and your [workflow rules](/settings) (each notification, task and tag a rule adds, named after the rule).
- Settings changes are rows: API keys made and revoked, webhooks added, edited, paused, deleted, tested or retried, workflow rules created, edited, paused, moved or deleted, call scripts created, edited, moved or deleted, and Google Sheets connected or disconnected (each person's own, and the live reporting Sheet). A webhook is named by its site only (for example `https://hooks.example.com/…`), because the rest of its address can hold the receiver's password; open the webhook on Settings to see the whole address.
- A rep ticking the call script's questions during a call is a row on the lead (**Ticked the call script's questions**), one for each save, with the questions asked before and after.
- A lead's contacts are rows on the lead: **Added a contact**, **Edited a contact** (with what changed), **Removed a contact** and **Made a contact the primary**, also when "Who decides?" names or adds the decision maker. A Do not call mark records which contact asked.
- Sign-ins are rows, and so are refused sign-ins (for example a gmail.com address).
- Downloads are rows: Organizations, Calls, Forecast, Sales Analytics, the audit log's own CSV, and the full export (asked for, made, downloaded, and its zip deleted after 7 days). Send to Google Sheet is a row too (which list, the Sheet's name and how many rows), and so is a full export to a Google Sheet (asked for and made).
- A bulk action adds one row per record it changed plus one **Bulk action** row for each batch; they share a request id in the CSV.
- Nothing is ever removed from the audit log, and its rows can't be edited. The one exception is the link to the person: it is cleared when a user is removed, and moves to the kept account when two accounts are merged; the name and email shown stay as they were.

## If something went wrong

- A row says **(empty)** before a value? The field had no value then.
- The record isn't a link? It no longer exists (for example a deleted task, or a removed user), or it is a setting.
- The person's name looks old? Rows keep the name and email the person had at the time.
- Can't find something that was only looked at, not changed? Reads and page views are not recorded.
- Looking for what an Instantly reply said? The audit log doesn't keep email text; the lead's timeline and its Instantly conversation show it.
