# Done rules: create a JustCall campaign from the CRM (unit 3.24)

Written by the orchestrator on 2027-01-01 from the management demo of 2026-12-31 (Hunza Khan) and the user's "yes to everything else, have these being worked on asap". Quoted words are Hunza's or the user's; the rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. Hunza: "if I go on organization here and I click select all and export to [JustCall], it literally creates a campaign for me… I literally have to click one button and it did it." *Orchestrator's wording:* in the bulk "Add to JustCall campaign" box there is a **New campaign** choice: type a name, confirm, and the CRM creates the campaign in JustCall and adds the selected leads to it, with the same skips (do not call, Trash, no phone, already in it) and the same result message as adding to an existing campaign. The new campaign appears on the Sales Dialer page at once.
2. **Verify first.** Before building, the worker confirms from JustCall's API documentation that a campaign can be created through the API with the CRM's current credentials, and records the endpoint in `docs/architecture.md`. If it cannot, the worker stops and reports BLOCKED with what the API allows, so the user can decide (the fallback would be "add to an existing campaign" plus a link to create one in JustCall).
3. The 2.16/2.17 export rules (every lead JustCall-exported is marked, each person's JustCall login equals their CRM sign-in email, DNC blocks export) are unchanged.
4. `all-features.md` rules apply.
