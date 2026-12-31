# Done rules: lead states replace the work tab (unit 3.20)

Written by the orchestrator on 2027-01-01 from the management demo of 2026-12-31 (Hunza Khan) and the user's answer "and 10 yes" to the orchestrator's proposal (drop the free-text work tab as a filter in favour of CRM-derived states). Quoted words are Hunza's or the user's; the rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Why.** Hunza: "the field new doesn't really mean [anything]… because the work tab really tells you what's new, what's in the cold call sequence, follow up review, warm lead"; "there's no way to control the work tab"; "if the team wanted to find all the new records that they're calling for the first time, there's no way to do so."
2. **A state the CRM derives**, shown on every list, the board card, the slide-over and the record, and usable as a filter and in the CSV, with these values: **Never called** (no call on the lead and no outcome logged, status New or no status change yet), **In follow-up** (a running track; shows which track and step), **Callback** (Callback requested with an agreed time ahead), **Email due** (an open email step), **Meeting** (a booked meeting ahead), **Nurture**, **Closed for now**, **Do not call**, **Interested**, **Review** (a Review item open on the lead), **In Trash**. The exact derivation order is the worker's to propose in `docs/architecture.md`; a lead has exactly one state.
3. **New has no due date.** Hunza: "it should have no due date… because it's new." A Never called lead shows no due date and no overdue; it appears in Today's "New leads to call" (unit 3.14).
4. **The work tab** stops being a filter and a column; the imported text stays on the record, read-only, under the lead's details ("Work tab (imported)"), so nothing is lost, and the import keeps accepting it.
5. **Who sees whom is unchanged.** Reps see the states on the leads they can see today.
6. `all-features.md` rules apply.

## Out of scope
Renaming statuses; new follow-up logic; the Overview (4.2).

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". **R03** defines a first call: no recorded attempt, a usable phone number, no contact stop, no open obligation, and an owner; attempts are counted from the timeline and synced calls without counting one interaction twice, and an empty sync result does not prove zero attempts; a reliable first-call filter in the existing list; exclusions explained in the review view (a lead with a stale agreement or an overdue step and no open task goes to review, not into first calls); stopped contacts out of every actionable queue. Run 2's **shared rule** governs the derivation: one function returns a lead's current obligation (type, task ID, due time, owner, state) and every screen reads it. Rule 2's "Never called" is R03's first call. See `docs/done/second-walkthrough-runs.md`.
