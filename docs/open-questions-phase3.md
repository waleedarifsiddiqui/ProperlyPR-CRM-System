# Open questions for the user: Phase 3

Kept by the orchestrator, the same way as `docs/open-questions-phase2.md`. Every item has a default already built; nothing waits on an answer. Answers go to `docs/decisions.md`, and anything that changes code becomes a unit.

## A. Behaviour to decide

1. **Agreed time is still entered in Eastern (3.0).** The form says "Enter it in US Eastern time (ET), wherever you are." and previews the typed time in the lead's zone and in yours. Keep, or enter it in the lead's zone when that is known?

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

## C. Real-world checks (staging or production)

20. Today and the bell on localhost (3.1b): with an overdue, a due-today and a later task, Today lists them in that order with the overdue marked; the bell shows 2 on desktop and on the phone header; an admin assigning you a task bumps it live; opening the panel drops the new count; completing from Today removes the row and lowers the badge without reload; leave a tab open across midnight PKT and see "due today" roll over.
14. Tasks on localhost (3.1a): create one from "New task", one from "Also add a task" under a note, complete one and read the timeline line, mark the lead do not call and see the open outreach tasks cancelled; check the Due (PKT) label and the lead's-time preview.
7. Open a lead with a full US address on your phone and on desktop: "Lead's time … · City, ST" and "Your time … PKT" side by side, both ticking; a lead with no address and no phone shows "Lead's time unknown".
