# Open questions for the user: Phase 3

Kept by the orchestrator, the same way as `docs/open-questions-phase2.md`. Every item has a default already built; nothing waits on an answer. Answers go to `docs/decisions.md`, and anything that changes code becomes a unit.

## A. Behaviour to decide

1. **Agreed time is still entered in Eastern (3.0).** The form says "Enter it in US Eastern time (ET), wherever you are." and previews the typed time in the lead's zone and in yours. Keep, or enter it in the lead's zone when that is known?
21. **Answered 2026-12-24: "B: calls notify the rep"** (rule 8 in `docs/done/notifications.md`). A JustCall call a rep made or took that matched no lead (or several) now notifies that rep and opens the Review page for the call; unmatched Instantly replies notify nobody. Built in 3.2a. The original question: **Review items with no lead notify nobody (3.2a).** Rule 1(b) says "a lead of theirs gets a Review item (an unmatched JustCall call or an Instantly reply that needs sorting)", but an unmatched call and an unmatched Instantly reply are exactly the items that have no lead yet, so there is no rep to tell; today they notify nobody. Keep, or notify someone else for them (for example the rep who made or took an unmatched call, or the admins)?

## B. Workers' judgement calls: confirm or change

2. **Split states use their main zone (3.0):** TX → CT (El Paso is MT), FL → ET (the western Panhandle is CT), IN/KY/MI → ET, TN/KS/NE/ND/SD → CT, ID → MT (the north is PT), OR/NV → PT, AK → AKT. The rule puts the address state first, so an El Paso address with a 915 phone shows CT.
3. **Area codes that span two zones are left out (3.0),** so a lead with no usable address and one of these shows "Lead's time unknown": 850/448, 812/930, 270/364, 308, 605, 208/986, 807. All of South Dakota and Idaho is unknown unless the address has the state. Canadian 250 and 709 cover small areas on another zone.
4. **Arizona is labelled "MST" (3.0),** not "MT", since it has no daylight saving.
5. **Layout (3.0):** in the Interested and Organizations tables the lead's time is the first line and your time a smaller muted second line; board cards, the Today rail and Next up use one line ("9:30 AM CT · your time 8:30 PM PKT"). Today's rail is still laid out on Eastern hours, with the Eastern time as a ruler on the left.
6. **Before hydration (3.0)** the clocks show "--:--" and the minute can show up to 15 seconds late, the same as the top-bar clock.

8. **Custom tasks survive do-not-call (3.1a).** Marking a lead do not call cancels its open Call back, Send info and Follow up tasks; a Custom task stays open (it may not be outreach), and a Custom task can still be created on a do-not-call lead. Keep, or cancel and refuse Custom too?
9. **Delete is a hard delete (3.1a);** the timeline keeps a "Task deleted" row. Keep, or soft-delete?
10. **An owner keeps the right to act on their tasks after the lead moves to another rep (3.1a),** and tasks don't follow a reassignment. Keep, or move open tasks to the new rep?
11. **Who can be a task's owner (3.1a):** a rep only themselves; an admin any approved person who can see the lead. Keep, or let reps with the assign-reps permission pick another owner?
12. **Call and Email on a task row show only to the task's owner or an admin (3.1a);** everyone else uses the record's own buttons.
13. **"Call back" one-click appears on JustCall call rows only (3.1a),** not on other timeline rows.

15. **What the bell counts (3.1b):** only the person's own open tasks (admins too): overdue, due today (Karachi day), and tasks someone else assigned to them since they last opened the bell, each task once. Keep, or give admins a team-wide count?
16. **"Seen" (3.1b):** opening the bell panel marks the new tasks it shows as seen (the mark is the newest assignment time shown, never moved back); rows stay listed until the panel closes.
17. **Today's list (3.1b):** overdue, due today, next 7 days, then "Show all (n)"; at most 300 open tasks loaded; the admin's Mine / Everyone's tasks choice lives in the URL (`?tasks=everyone`).
18. **Migration 0023 adds two columns beyond the brief (3.1b):** `tasks.assigned_by_id` and `assigned_at`, so an admin re-assigning an existing task counts as newly assigned for its new owner. The orchestrator agrees; confirm.
19. **Until the page has hydrated (3.1b)** Today's controls, Call and Email on its rows and the bell button are disabled, the project's existing pattern (Search, the board's column select). The same guard is missing on the record's status select (known-limits, `organization.spec.ts:104`); add it?
22. **Which Review items notify the rep (3.2a):** every item on a lead of theirs, read literally: including reasons only admins can see on Review (a call with a do-not-call lead, a failed removal from JustCall or Instantly), and items the rep caused themselves (for example a "Wrong / Bad Number" they chose, or their own edit giving the lead a do-not-call lead's phone). The row then opens the lead, not the Review item. Keep, or leave out admin-only reasons and the rep's own doing?
23. **Big imports (3.2a):** a CSV import that gives a rep 500 leads writes 500 "Lead assigned to you" rows (plus any Review items on them); the bell shows the newest 100 and counts them all. Keep one per lead, or one summary row per import ("Waleed gave you 500 leads from organizations.csv")?
24. **Who counts as "someone else" (3.2a):** a call claiming an unassigned lead for the rep who made or took it (even when an admin attaches the call to the lead from Review), a rep claiming one with "Assign to me", and anyone assigning a lead to themselves notify nobody; a new lead from an import that takes its organization's existing rep isn't counted as an assignment. An admin giving a lead to another admin notifies that admin.
25. **Reading (3.2a):** opening the bell doesn't mark notifications read; tapping one marks it read and opens the lead, and "Mark all read" clears the rest. A row about a lead the rep can no longer open has its own "Mark read". The bell lists the newest 100.
27. **A row keeps showing the organization's current name (3.2a)** even after the lead went to another rep, so a rep can still see that lead being renamed (nothing else about it). The alternative is to store the name when the notification is made and show that. Keep?

28. **Only hunza.k can connect or disconnect the shared mailbox (2.15),** whatever their role; other admins only see its state. If hunza.k's account is ever unavailable (leave, suspended), nobody can reconnect sending until it is back or the address is changed in code. Keep, or let any admin disconnect in an emergency (connecting would still need hunza.k's Google account)?
29. **The shared mailbox survives removing hunza.k's CRM account (2.15):** the permission isn't tied to the user row (`connected_by_id` just clears), so emails keep going until someone disconnects. Keep, or stop sending when that account is removed or disabled?
30. **The display name is "ProperlyPR" for every email (2.15),** never the rep's name, and the message carries no rep address or Reply-To, so replies go only to hunza.k's inbox; the rep is named only in the CRM (timeline, My calls and emails). Should the rep's name appear anywhere the recipient sees (a signature line, "Sehar at ProperlyPR")?
31. **The seed data has `hunza@properlypr.com`, not `hunza.k@properlypr.com` (2.15).** Local databases built from the seed have no account that can connect the shared mailbox until hunza.k@properlypr.com signs up or is added on Settings → Users. Rename the seed's account to hunza.k@properlypr.com?

## C. Real-world checks (staging or production)

32. The shared sender on localhost, then once on production right after the release (2.15): sign in as hunza.k@properlypr.com, Settings → **Connect hunza.k@properlypr.com**, choose that account on Google's screen. Then as a rep, email a lead you can read: it arrives from "ProperlyPR <hunza.k@properlypr.com>", the copy is in hunza.k's Sent folder, a reply reaches hunza.k's inbox, and the timeline says "Email sent by <rep>". Steps in `docs/deployment.md`, "Shared sender (unit 2.15)".

26. Notifications on localhost (3.2a): as an admin give a rep a lead, and watch the rep's bell go up without a reload, with "By <you> · … PKT"; the rep taps it and the lead opens; a "Wrong / Bad Number" on the rep's lead shows "Review item: …"; give the lead to someone else and the row says it can't be opened; "Mark all read" on the phone clears the computer's bell; call a number no lead has and the bell shows "Review item: Call that matched no lead", which opens that call on Review.
20. Today and the bell on localhost (3.1b): with an overdue, a due-today and a later task, Today lists them in that order with the overdue marked; the bell shows 2 on desktop and on the phone header; an admin assigning you a task bumps it live; opening the panel drops the new count; completing from Today removes the row and lowers the badge without reload; leave a tab open across midnight PKT and see "due today" roll over.
14. Tasks on localhost (3.1a): create one from "New task", one from "Also add a task" under a note, complete one and read the timeline line, mark the lead do not call and see the open outreach tasks cancelled; check the Due (PKT) label and the lead's-time preview.
7. Open a lead with a full US address on your phone and on desktop: "Lead's time … · City, ST" and "Your time … PKT" side by side, both ticking; a lead with no address and no phone shows "Lead's time unknown".
