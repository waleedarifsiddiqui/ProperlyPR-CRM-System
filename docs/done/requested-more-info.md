# Done rules: "Requested more info" goes (unit 3.18)

Written by the orchestrator on 2027-01-01 from the management demo of 2026-12-31 (Hunza Khan) and the user's "yes to everything else, have these being worked on asap". Quoted words are Hunza's or the user's; the rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. Hunza: "So what is requesting more info… It's going to be sent through an email." The user: "Yeah, I think that's all it. I can remove that." *Orchestrator's wording:* the status **Requested more info** is removed from every status list, filter, board column, import and export. Everything that used to land on it lands on **Email requested**: JustCall's matching disposition, Instantly's reply classes, the CSV import, N8N.
2. **Existing leads** on Requested more info are moved to Email requested by the migration, with one timeline row each saying so; their tracks are not started by the migration (nobody logged anything).
3. **Tests and docs** that name the old status are updated; the enum value may stay in the database for history rows.
4. `all-features.md` rules apply.

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". Consistent with **R08** (remove Requested more info, map existing records to Email requested in a reviewed migration). Built as part of Run 4 or on its own, whichever comes first. See `docs/done/second-walkthrough-runs.md`.
