# Done rules: N8N endpoint (unit 2.5)

Set by the user on 2026-12-20. Only the user changes this file.

## The user's words

Scope: "build A, B and C now (one endpoint, three message kinds), D as a note-only variant, and leave E for when you know what the brief should contain." (A = research notes on an existing organization, B = new organizations, C = filling empty fields on an existing organization, D = signals, note only, E = call-prep brief, not in this unit.)

Rule 1: "What N8N should never do: change status, assign or reassign reps, clear do-not-call, delete anything, or trigger any email/SMS/call."

## Rules 2–8

Drafted by the orchestrator on 2026-12-20 from its recommendation to the user; the user approved them as written the same day ("yes").

2. N8N can add a note to an existing organization, add a new organization, and fill empty fields on an existing organization. Nothing else.
3. A new organization from N8N goes through the same path as a CSV row: status New, unassigned, the same duplicate and validation checks, with issues on Review.
4. Filling fields never overwrites what a person typed: empty fields only. A phone or email from N8N goes through the same shared-phone and do-not-call checks as the import.
5. A note may be added to a do-not-call lead, but nothing N8N sends can make a do-not-call lead callable or lift an outreach pause.
6. Each N8N workflow has its own key, created and revoked by an admin in the CRM (stored hashed, shown once). A push without a valid key is refused. Pushes have a size cap and a rate limit, and every push is logged with the workflow name.
7. Every change N8N makes appears on the timeline as made by "N8N (workflow name)".
8. The rules in `all-features.md` apply as always: sign-in unchanged, do-not-call enforced on the server, the admin key screen works on a phone, automated tests.
