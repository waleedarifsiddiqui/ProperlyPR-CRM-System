---
title: See how each rep is doing on Sales Analytics
section: admins
order: 25
screens: /sales-analytics, /calls
---
As an admin, [Sales Analytics](/sales-analytics) shows every person's calls, conversions, follow-up discipline, emails and call coaching for a period, with a team total and the last eight weeks. Use it in place of JustCall's analytics.

## Steps

1. Open [Sales Analytics](/sales-analytics). It starts on **This week**.
2. Pick **Today**, **This week** or **This month**, or fill in **From (ET)** and **To (ET)** and press **Show custom range**. Every day, week and month is US Eastern.
3. Read one row per rep. Admins are listed too, marked **Admin**, when they have something to count in the period. **Team total** counts the team's activity together: a lead that two people moved to Interested counts once, so the total can be less than the column added up, and its weekly bars include admins who were active in those weeks.
4. Open **How each number is counted** under the table to see what each column counts. For example, **Connected** means an outgoing call JustCall marks answered. A move to **Interested** or **Meeting booked** counts for the person who made it, or for the lead's rep when JustCall or Instantly made it.
5. On a computer, the small bars under the **Team total** numbers (and your own row, if you are listed) show the last eight weeks.
6. Press a person's name for their detail: every number with the team average, the eight-week bars, and the dispositions on their calls. **Calls made**, **Connected**, **Talk time** and **Calls scored** open all their calls for the period on [Calls](/calls), made and taken, so that list can hold more calls than the number.
7. Slide to the **Coaching** group for each rep's averages from the coaching notes Claude made of their calls: **Calls scored**, **Questions asked** (the share of the call script's questions asked), **Talk share** (how much of each call the rep spoke, on average) and **Objections per call**.
8. Press **Download CSV** to get the table as shown, with the period in the file name, or **Send to Google Sheet** for the same rows in a new Sheet in your Drive. The live reporting Sheet has this week and this month for everyone ([Connect the live reporting Sheet](live-sheet.md)).
9. Under it, **Conversion by source** shows every lead by where it came from (**CSV import**, **N8N**, **Campaign import**, **Added by hand**, **Referral**, **Unknown**): **Leads added** in the period, and how many moved to **Interested**, **Meeting booked** and **Won**, each lead once, counted as in the table above. **All leads** adds them up. Its own **Download CSV** gets this table, and its **Send to Google Sheet** puts the same rows in a new Sheet.

## What happens next, by itself

- The numbers are worked out from the CRM's own records each time the page opens: the calls JustCall sends, status changes, steps and tasks, emails, and the coaching notes already made from call transcripts. Nothing is fetched from JustCall, Instantly or Anthropic, and nothing on the page changes a lead.
- A rep who opens the page sees only their own row and the team average, never another person's name or numbers. A rep who opens someone else's detail link gets "not found". Their **Conversion by source** counts only the leads they are the rep of now.

## If something went wrong

- **Texts sent** and **Texts received** show —: texting isn't built yet. **Won** counts the leads moved to Won in the period.
- **No next step** is counted only as things stand now, so it shows — for a period that ended before today, and for earlier weeks in the bars.
- A rep's calls are missing? Their JustCall agent email must be their CRM sign-in email, or one of the extra sign-in emails on their account ([Users](/settings/users)).
- People who are pending or disabled aren't listed, and their activity isn't in the team total.
- Many leads under **Unknown** in **Conversion by source**? They were added before the CRM recorded sources and didn't come from an import. Correct a lead's **Source** in **Edit details** on its page if you know where it came from.
- **API** isn't listed: nothing adds leads through an API yet.
- The **Coaching** numbers are low or empty? Only calls JustCall sent a transcript for are scored, and only from the release of coaching notes on; calls under 20 words aren't scored.
