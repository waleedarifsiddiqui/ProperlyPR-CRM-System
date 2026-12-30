# Done rules: reporting (units 4.1 deal value, 4.2 Overview, 4.3 Sales Analytics, 4.4 Forecast, 4.5 Goals)

Drafted by the orchestrator on 2026-12-31 from the user's answers in chat ("let's set rules for all the phases", "do we have an analysis tab for all the reps? who is doing good etc", "look online at how other sales companies do this in their crm and give me more ideas"). The user's words are the quoted option labels. The rest is the orchestrator's wording. Only the user changes this file.

## 4.1 Deal value

1. Each lead gets **Deal value (USD)** and **Expected close date**, editable on the record and slide-over by anyone who can edit the lead, with history rows.
2. **Probability:** "From the status, admins set the % per status". Settings holds a % for each status (defaults: New 5, Contacted 10, Interested 20, Meeting booked 40, Proposal sent 60, Won 100, everything else 0); a lead's probability is its status's %; reps do not set it per lead. Weighted value = value × probability.
3. A lead moved to Won keeps its value as the amount won; Not interested, Closed for now, Do not call and Trash count 0 in forecasts but keep the entered value.

## 4.2 Overview

4. **Who sees whom (4.2 and 4.3):** "Admins see everyone; reps see only themselves". A rep's view shows their own numbers against the team average with no other names; the admin view shows every rep and the leaderboard.
5. **Content** (the user chose all four): today's activity (calls, connects, emails, texts, meetings booked; live, with yesterday and the 7-day average); pipeline by status with counts and weighted value and the change since last week; follow-up health (overdue steps, leads without a next step, replies unanswered, per rep); the team goal's progress and the top three on this week's leaderboard.
6. Every number links to the list behind it (the leads, the calls, the steps).

## 4.3 Sales Analytics

7. **Per rep and per period** (day, week, month, custom range; PKT days), the user chose all four groups: calls made, connected and answer rate, talk time; dispositions and conversion (leads moved to Interested, Meeting booked, Won; call-to-meeting rate); follow-up discipline (steps done on time vs overdue, leads without a next step, average days to first follow-up); emails sent, replies received, reply rate, texts sent and received.
8. A **team total** row and a **trend** (the last 8 weeks) for each metric; CSV download of the table.
9. Numbers come from what the CRM already stores (calls from JustCall, emails, texts, tasks, tracks, history); nothing is fetched from JustCall for this page, so reps and admins need not open JustCall's analytics.

## 4.4 Forecast

10. "Monthly, by expected close date, per rep and team": this month and the next two, each with weighted total (value × probability) and best case (full value of open leads), the leads behind each number, and Won so far in the month. Leads with no expected close date are listed apart as "undated" and left out of the totals.

## 4.5 Goals

11. **Quotas** (the user's four): calls per day, meetings booked per week, deals won per month, revenue per month. Admins set them per rep and for the team on Settings; a rep's goal history is kept so past months read correctly.
12. **Pace and team goal:** Today shows each rep "N more today to stay on track" for the daily and weekly goals; the team goal shows progress and each rep's share.
13. **Leaderboard and streaks:** a board by today / this week / this month on one metric at a time (admins pick the default), admin-visible with names; a rep sees their own rank and the team average. A streak counts consecutive working days hitting the daily call goal and shows on Today.
14. **Contests:** admins create a contest (name, metric, start, end, participants); standings show on Today for participants while it runs and the result is kept.
15. **Scorecard, needs-help, ramp:** a per-rep scorecard page for 1-on-1s (goals, pace, 4-week trend, follow-up discipline); a rep under 60% of pace by mid-period is flagged to admins only; a ramp goal (a reduced quota for a rep's first N weeks, set by the admin) replaces the normal goal while it lasts.
16. **Celebrations:** a bell notification to the whole team when a lead is moved to Meeting booked or Won, naming the rep (admins can turn it off on Settings).

## All units

17. Reporting reads data only; nothing on these pages changes a lead. `all-features.md` rules apply as always.
