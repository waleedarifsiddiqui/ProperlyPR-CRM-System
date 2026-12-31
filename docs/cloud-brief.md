# Cloud brief

Read by the ProperlyPR CRM cloud worker (a claude.ai cloud scheduled task fired on demand). The orchestrator writes one unit's brief here, commits it to `staging`, then fires a run. The cloud worker builds exactly what this file says and nothing else. (A second worker reads `docs/cloud-brief-b.md`; ignore that file.)

## Status

**Unit assigned: 3.7d, the Nurture page.** Branch `unit/3.7d` from the head of `origin/staging` at the moment you start (`c33a2c2` or newer). Another cloud run is building unit 2.18 (the Sales Dialer page) at the same time on its own branch, and a local worker is finishing unit 5.6 (Meetings) — don't touch their areas.

## Done rules
- `docs/done/nurture.md` — all five rules apply.
- `docs/done/all-features.md` — applies to every unit. Rule 6 (`docs/guide/`) does NOT apply yet (unit 3.12 Help isn't built; `docs/guide/` doesn't exist).

## Read first
- `AGENTS.md`; `.claude/agents/feature-worker.md`; `.claude/agents/review-gate.md`.
- `docs/architecture.md` is large: grep it. Relevant: "Follow-up tracks (unit 3.7a-1)" (how `lead_tracks` and their step tasks work; the nurture track: day 30/60/90, after Not interested every 90 days), the Today page (owner filter `/today?tasks=everyone&owner=<id>`), "Sales inbox" (unit 5.1: how a list page uses `visibleTo` from `src/server/leads.ts`), the shell sections (`src/components/shell/sections.ts`, `isBuilt`; unit 5.1b just removed the `emails-due` section — base your edit on the current file).
- The frontend-design guidance the project normally reads lives on the user's PC and isn't in the repo. In its place: match the existing app exactly (Today, Sales inbox, the Interested leads list; theme tokens in `src/app/globals.css`); add no new visual language, no decoration, no new colours; sentence case; plain verbs; an empty state that says what to do.

## What to build
`src/app/(app)/nurture/page.tsx` is a placeholder (`SectionPlaceholder`). Replace it with the page the rules describe:
- Every lead whose status is Nurture, visible to the person (`visibleTo`; reps their own, admins everyone with an owner filter like Today's).
- Columns: organization, person, owner, last contact (the newest call, email or outcome on the lead — say exactly what you used), next check-in (the open nurture step task and its due date), how many check-ins have happened (done nurture steps).
- Sorted by next check-in, soonest first; past-due shown as overdue the way Today shows overdue steps.
- A row opens the lead: the slide-over on a computer, the record on a phone — reuse what the Interested leads / Sales inbox lists use; don't invent a new way.
- Nothing is changed from the page; the engine (tracks, templates, drafts) is untouched.
- Mark the section as built in `sections.ts` (the `isBuilt` clause).
- Live refresh if the other lists have it (`lead.changed`), otherwise plain.
- Phone layout: works at Pixel 7 width with no sideways scrolling (`expectNoHorizontalOverflow` in the e2e spec, like the other specs).
- **No migration**: this unit reads data that already exists. If you truly need a schema change, stop and report BLOCKED (unit 5.6 owns migration 0038).

Docs: a "Nurture page (unit 3.7d)" section in `docs/architecture.md`; a line in `docs/known-limits.md` if anything is left; `docs/deployment.md` only if there is anything to do on release. **Do not edit `docs/open-questions-phase3.md`** (other units are appending to it): list your open questions and real-world checks in the PR body, numbered from **140**; the orchestrator files them.

## Checks and baselines
`npm run check`: 63 files / 1759 unit tests. Full Playwright (phone + desktop): about 321 passed / 17 skipped / 0 failed. Known flaky specs: `organization.spec.ts:104`, `dock.spec.ts:389/335/432`, `follow-up.spec.ts:100` (phone), `follow-up-surfaces.spec.ts:99` (phone), `shell.spec.ts:76`, `workspace.spec.ts:410`.

## Out of scope
The Nurture track itself, templates, AI drafts, any other page, the sidebar beyond `isBuilt`.

## Cloud sandbox notes (learned 2026-12-31)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 under `/opt/pw-browsers`; run Playwright with a wrapper config *outside the repo* that imports `playwright.config.ts` and sets `use.launchOptions.executablePath` to that build (absolute `testDir` and `webServer.cwd`). Do not change the repo's config.
- The full suite with 2 workers runs out of memory (the dev server is SIGKILLed during the 10 MB import test and every later test fails with ECONNREFUSED). Run the two projects separately, or `--workers=1`.
- `organization.spec.ts:104` fails about 1 run in 3 there on both projects, with or without the unit's changes (known flake).
- There is no Agent tool in a cloud run: start the review-gate reviewer with `claude -p --agent review-gate` on the review request, read-only tools plus the check commands, and quote its verdict line.
