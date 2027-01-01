# Cloud brief A

Read by cloud worker A. The orchestrator rewrites this file before each run.

## Status

A documentation task, no code: **the open-questions decision list**. `docs/open-questions-phase3.md` holds ~250 numbered questions left by reviewers and merge workers since 2026-12-31, most never answered. Turn them into one short document the product owner can decide from in an hour. Branch `unit/run-oq-decisions`.

Staging is at **f3fdb2e** (today: 4.2, 3.13, 3.11, 3.33, 3.34, 3.10, 4.3b, 6.5 and 4.6 all landed; migrations through `0069_call_scores`, journal 70). Base your branch on `origin/staging` at that commit or newer. Open a PR to `staging`; never push `staging` or `master`. Read `AGENTS.md` first. Search `docs/architecture.md` with Grep; never read it whole.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

No feature rules apply (no code changes). `docs/done/help.md` does not apply either. Write for the product owner: plain words, no code terms, every question a single line.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `docs/open-questions-phase3.md` whole (it is the input), `docs/roadmap.md` (which unit each question belongs to and whether the unit shipped), `docs/decisions.md` (decisions already taken — a question that one of them answers is closed, cite it), `docs/known-limits.md` (a question already recorded as a known limit is "confirm as built").

## What to build

Write `docs/open-questions-decisions.md`:
1. A first section "Decide now" with the questions that change what a rep or admin sees or what leaves the CRM (data sent to Google, Anthropic, JustCall, the API): each as one line "<number>. <question in plain words> — Recommended: <answer>, because <one reason>". Group by area (Calls and coaching, Contacts, Sources, Sheets and exports, Follow-up and drafts, Overview and analytics, Audit and API, Help and layout). Put the ones with the biggest effect first inside each group.
2. A second section "Confirm as built" for questions where the reviewer asked "keep?" about a sensible default: one line each, the same shape, grouped the same way.
3. A third section "Already answered" listing numbers closed by `docs/decisions.md` or by a later unit, with the decision cited.
4. A fourth section "Duplicates" pairing questions that ask the same thing (keep one number as the main).
5. At the top, a count per section and the total, and the staging commit you read.
Do not edit `docs/open-questions-phase3.md` itself. Do not answer on the user's behalf anywhere else.

## Checks and baselines

`npm run build` is not needed (no code), but run `npm run lint` once to be sure nothing else changed. Check every number from the source file appears exactly once across the four sections. Review per the sandbox notes: the reviewer checks completeness (every number placed once) and that every "Recommended" line has a reason.

## Out of scope

Any code change; any change to the questions file, the roadmap, decisions or known limits; deciding anything — recommendations only.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
