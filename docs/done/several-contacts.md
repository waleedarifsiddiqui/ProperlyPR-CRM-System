# Done rules: several contacts per organization (unit 3.10)

Drafted by the orchestrator on 2027-01-01 and approved by the user the same day ("yes"), after the user chose, for the DNC question, to keep DNC on the lead (orchestrator's recommendation, user: "yes"). The unit itself comes from the user's 2026-12-31 gap-check answer "add 1 and 2 3 4". The wording below is the orchestrator's. Only the user changes this file.

## Rules

1. **Contacts.** An organization can have several contacts, each with name, role (owner, office manager, decision maker, other), phone, email and notes. The person already on each lead becomes its first contact.
2. **Primary contact.** The lead's working phone and email point at one contact (the primary); a rep can switch which contact is primary.
3. **Call, Text and Email pick a contact** (default: the primary); every call, text and email logged records which contact it was with.
4. **Gatekeeper outcomes** ask who the decision maker is (pick an existing contact or add one).
5. **Imports and duplicates.** Imports (CSV, N8N, campaign) keep creating one contact; duplicate detection (3.4a) matches on any contact's phone or email; merge (3.4b) carries all contacts to the survivor.
6. **DNC stays on the lead** and blocks every contact; the contact who asked is recorded.
7. `all-features.md` rules apply as always (Help page included).
