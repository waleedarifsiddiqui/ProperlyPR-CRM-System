# Cloud brief B

Read by the second ProperlyPR CRM cloud worker (a claude.ai cloud scheduled task fired on demand). Same contract as `docs/cloud-brief.md`: build exactly what this file says and nothing else. (The first worker reads `docs/cloud-brief.md`; ignore that file.)

## Status

**Unit assigned: 2.18, the Sales Dialer page.** Branch `unit/2.18` from the head of `origin/staging` at the moment you start (`c33a2c2` or newer). Another cloud run is building unit 3.7d (the Nurture page) at the same time on its own branch, and a local worker is finishing unit 5.6 (Meetings) — don't touch their areas.

## Done rules
- `docs/done/sales-dialer-page.md` — all four rules apply.
- `docs/done/all-features.md` — applies to every unit. Rule 6 (`docs/guide/`) does NOT apply yet (unit 3.12 Help isn't built; `docs/guide/` doesn't exist).

## Read first
- `AGENTS.md`; `.claude/agents/feature-worker.md`; `.claude/agents/review-gate.md`.
- `docs/architecture.md` is large: grep it. Relevant: "Sales Dialer campaigns (unit 2.16)" and "Campaign contacts into the CRM (unit 2.17)" (how `lead_dialer_campaigns` rows are written and removed; `removed_reason` values `do_not_call` / `paused` / `trashed`), the Calls page (`src/components/calls/calls-list.tsx`, `DateFilter`), "Sales inbox" (unit 5.1: how a list page uses `visibleTo` from `src/server/leads.ts`), the shell sections (`src/components/shell/sections.ts`, `isBuilt`; unit 5.1b just removed the `emails-due` section — base your edit on the current file).
- The frontend-design guidance the project normally reads lives on the user's PC and isn't in the repo. In its place: match the existing app exactly (Calls page, Sales inbox, the Interested leads list; theme tokens in `src/app/globals.css`); add no new visual language, no decoration, no new colours; sentence case; plain verbs; an empty state that says what to do.

## What to build
`src/app/(app)/sales-dialer/page.tsx` is a placeholder (`SectionPlaceholder`). Replace it with the page the rules describe:
- A list of the JustCall Sales Dialer campaigns the CRM knows about (distinct `campaign_id` / `campaign_name` in `lead_dialer_campaigns`): name, how many leads are in it now (not removed), how many were removed and why (do-not-call, paused, trashed), when a lead was last added. Reps see only campaigns holding at least one of their own leads, with counts over their own leads; admins see everything.
- Opening a campaign (a second view or an expandable section — your call, keep it simple) lists its leads: organization, person, phone, who added it and when, the lead's current status, last call outcome (newest call on the lead, from `calls`). Removed leads shown separately or marked, with the reason.
- No live JustCall calls on this page (rule 2); it reads CRM records only.
- A lead row opens the lead: slide-over on a computer, record on a phone — reuse what the other lists use. Nothing is changed from the page (rule 3).
- Mark the section as built in `sections.ts` (the `isBuilt` clause).
- Phone layout: works at Pixel 7 width with no sideways scrolling (`expectNoHorizontalOverflow` in the e2e spec).
- **No migration**: this unit reads data that already exists. If you truly need a schema change, stop and report BLOCKED (unit 5.6 owns migration 0038).

Docs: a "Sales Dialer page (unit 2.18)" section in `docs/architecture.md`; a line in `docs/known-limits.md` if anything is left; `docs/deployment.md` only if there is anything to do on release. **Do not edit `docs/open-questions-phase3.md`** (other units are appending to it): list your open questions and real-world checks in the PR body, numbered from **150**; the orchestrator files them.

## Checks and baselines
`npm run check`: 63 files / 1759 unit tests. Full Playwright (phone + desktop): about 321 passed / 17 skipped / 0 failed. Known flaky specs: `organization.spec.ts:104`, `dock.spec.ts:389/335/432`, `follow-up.spec.ts:100` (phone), `follow-up-surfaces.spec.ts:99` (phone), `shell.spec.ts:76`, `workspace.spec.ts:410`.

## Out of scope
"Add to Sales Dialer", removals, the campaign import, JustCall calls, any other page, the sidebar beyond `isBuilt`.
