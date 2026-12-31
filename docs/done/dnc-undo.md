# Done rules: a rep can undo their own Do not call mistake (unit 3.28)

Written by the orchestrator on 2027-01-01 from the salesperson walkthrough (`docs/reviews/salesperson-walkthrough-2027-01-01.md`, friction 20) and the user's "yes" to "let the rep undo within 10 minutes". Everything below is the orchestrator's wording. Only the user changes this file.

## Rules

1. The person who marked a lead Do not call can **clear it within 10 minutes** from the lead (slide-over, record) with a required one-line reason; after that only an admin can, on the Do Not Call page, as today.
2. Clearing restores the previous status, writes a timeline row ("Do not call cleared by <rep>: <reason>") and re-enables Call, Email and export; it does not restart any track (the rep logs the next outcome).
3. The toast's Undo after "Mark do not call" uses the same path, so Undo also clears the flag (today it puts the status back but leaves the flag set).
4. The Do Not Call page lists the clearance with who and why, as admin clearances are listed. The 2.3c do-not-call phone-number blocks follow the flag.
5. `all-features.md` rules apply.

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". **Withdrawn.** R06 says "a status edit must never clear a stop" and "verify a rep cannot lift a stop through a normal edit"; the existing release path (an admin clears do not call with a reason) stays the only one, and R06-D checks that it records actor, reason and time. Unit 3.28 is not built. See `docs/done/second-walkthrough-runs.md`.
