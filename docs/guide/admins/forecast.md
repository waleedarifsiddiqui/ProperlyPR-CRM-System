---
title: Read the team's forecast
section: admins
order: 125
screens: /forecast, /organizations
---
[Forecast](/forecast) shows the deals you can expect to close this month and the next two, for each person and for the whole team. Use it to see how much is coming in and whose deals need a date or a push.

## Steps

1. Open [Forecast](/forecast). The three cards show this month, next month and the month after, as US Eastern calendar months.
2. Read each card. **Weighted total** is each open lead's deal value times its status's probability, added up. **Best case** is the full value of the same leads. **Won so far** is the value of leads moved to Won during the month. Under each number is how many leads are behind it.
3. Press any number to open those leads on [Organizations](/organizations), already filtered. The filters show as dark chips, such as **Open in forecast** and **Expected close Jan 1, 2027 – Jan 31, 2027**. Press a chip to remove it.
4. Press **List the N leads** on a card to see that month's leads on the page, largest weighted value first. **Hide the list** closes it.
5. Under **By person**, each row is one rep, then **Unassigned** and **Team**. Press a name to show only that person's cards, lists and undated leads. **Show the whole team** goes back.
6. Check **Undated**. These open leads have a deal value but no expected close date. They are in none of the totals. Open each lead and give it a date.
7. Press **Download CSV** for one row per person and month, with the same numbers, or **Send to Google Sheet** for the same rows in a new Sheet in your Drive. The live reporting Sheet has them too ([Connect the live reporting Sheet](live-sheet.md)).

## What happens next, by itself

- The page is worked out fresh every time you open it, from the leads as they are now. Nothing on it changes a lead.
- A person's numbers are the leads assigned to them now. If you reassign a lead, it moves to the new rep's row.
- Changing a status's % under **Probability by status** on [Settings](/settings) changes the weighted totals the next time the page loads.
- Reps see only their own numbers and the team's totals, never anyone else's name or leads.

## If something went wrong

- A lead is missing from every month? Leads without a deal value are not in the forecast at all; the note at the bottom counts them and links to them. Leads with a close date before this month or after the third month are counted there too.
- A closed lead still shows its value on the record but counts 0 here? That is on purpose: Not interested, Closed for now, Do not call, marked do not call and Trash count 0 and keep the value.
- **Won so far** shows **—**? It does for months still to come: nothing can be won in them yet.
- A won deal is missing from **Won so far**? It counts leads moved to **Won** this month that are still Won and have a deal value. Add the amount won on the lead.
- A person is missing from **By person**? Admins, and accounts that are pending or disabled, are listed only when they own a lead counted in one of the three months.
