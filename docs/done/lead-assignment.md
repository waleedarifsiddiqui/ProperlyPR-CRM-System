# Done rules: lead assignment rules (unit 3.3)

Drafted by the orchestrator on 2026-12-31 from the user's answers in chat ("let's decide rules for phase 3 now"). The user's words are the quoted option labels: when the CRM assigns, "Import, hand-add, N8N, plus a button"; which rules, "Round-robin among active reps". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **When.** Every new lead that arrives with no rep gets one from the rules at the moment it is created: CSV import rows with an empty "Assigned rep", organizations added by hand, organizations created by N8N, and leads created by the campaign import (2.17). A CSV row whose "Assigned rep" column names a rep keeps that rep; the rules never override a person's choice. Admins also get an **"Assign unassigned leads"** button (Organizations list, admin only) that runs the rules over every unassigned lead outside Trash and Do Not Call, with a count before ("Assign 143 unassigned leads to 4 reps?") and a result after.
2. **The rule.** Round-robin among active reps: each new lead goes to the rep who received one longest ago, so every rep in rotation gets an equal share over time. Admins and pending or removed users are not in rotation unless an admin adds them. On Settings, admins see the rotation (who is in, who is out, how many leads each got in the last 30 days) and can take a rep out ("on leave") or put one back in; a rep out of rotation keeps the leads they have.
3. **Timeline and history.** An assignment by the rules writes the same `lead_assigned` history row and bell notification (3.2a) as a hand assignment, naming "the assignment rules" as the actor.
4. **Nothing else changes.** The rules set `assignedRepId` only, through `writeLeadChange`; status, do-not-call, work tab and every other field are untouched. A lead that is do-not-call, paused or in Trash is skipped by the button and left unassigned.
5. **Reps.** Reps see the result as today (the lead appears in their list and Today); they cannot change the rotation.
6. `all-features.md` rules apply as always. Later, not in this unit: by work tab, by industry, by state (the user chose round-robin only on 2026-12-31).
