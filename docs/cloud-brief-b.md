# Cloud brief B

Read by cloud worker B. The orchestrator rewrites this file before each run.

## Status

A Help-guide accuracy sweep, docs only: **every page in `docs/guide/reps` and `docs/guide/admins` checked against the app as it is on staging today**, after ten units landed in one day (4.2 Overview, 3.13 meeting drafts, 3.11 call scripts, 3.33 in-app dialer, 3.34 Help button and panel, 3.10 several contacts, 4.3b lead source, 6.5 Google Sheets, 4.6 call coaching). Branch `unit/run-help-sweep`.

Staging is at **f3fdb2e** (today: 4.2, 3.13, 3.11, 3.33, 3.34, 3.10, 4.3b, 6.5 and 4.6 all landed; migrations through `0069_call_scores`, journal 70). Base your branch on `origin/staging` at that commit or newer. Open a PR to `staging`; never push `staging` or `master`. Read `AGENTS.md` first. Search `docs/architecture.md` with Grep; never read it whole.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/help.md` (all its rules: format, audience, the three blocks, screens lines, unique `order`); `docs/done/all-features.md` rule 6 (Help stays current). Change pages only where the app and the page disagree, or a page is missing for something a rep or admin can now do; keep the voice and length the pages already have.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `docs/guide/README.md` or the top of `src/lib/guide.ts` for the page format and how the build validates pages; `src/components/help/help-button.tsx` and `src/lib/help-for-screen.ts` (3.34: the panel lists pages by their `screens` line, so every screen in `src/components/shell/sections.ts` and every Settings sub-page must keep at least one page); the ten units' sections in `docs/architecture.md` (grep each unit number).

## What to build

1. Run the app (`next dev` on 3100, e2e env, `POST /api/test/seed`, the fakes) and, page by page, compare each Help page's Steps, "What happens next, by itself" and "If something went wrong" with the real screens, as a rep and as an admin. Note every button label, filter name, card title or sentence that no longer matches.
2. Fix the pages: wording, labels, order of steps, missing new things (the Contacts card and "Call which contact?", the Source filter and Conversion by source, Send to Google Sheet and the Sheet import, the Coaching block, the Help button, the Overview page, call scripts, the dock turning itself on). Add a page only where a whole capability has none; keep `order` unique per section.
3. Write `docs/guide/SWEEP-2027-01-01.md` (not a guide page: no frontmatter, outside the reps/admins folders) listing each page touched and why, and each mismatch you found but could not settle (a question for the product owner), numbered from 940.

## Checks and baselines

`npm run build` exit 0 (it validates every guide page: frontmatter, links, unique order); `npm run lint` exit 0. Open the changed pages in the app's Help panel at 390 px for three screens. Review per the sandbox notes: the reviewer spot-checks five pages against the app.

## Out of scope

Any change under `src/` (if the app is wrong rather than the page, write it down in the sweep file instead); pages for units not yet on staging (3.35 tours, 3.36 popup, 3.37 models); rewording pages that already match.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
