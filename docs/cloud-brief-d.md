# Cloud brief D

Read by cloud worker D. The orchestrator rewrites this file before each run.

## Status

Unit **3.37 AI model per feature** is assigned: call scoring (4.6) moves to Claude Haiku 5.5, the AI email drafts (3.7b and 3.13) stay on Claude Opus 5.5, each model is set in one place with an environment-variable override, all in the background with no new UI. Branch `unit/3.37`.

Staging is at **f3fdb2e** (today: 4.2, 3.13, 3.11, 3.33, 3.34, 3.10, 4.3b, 6.5 and 4.6 all landed; migrations through `0069_call_scores`, journal 70). Base your branch on `origin/staging` at that commit or newer. Open a PR to `staging`; never push `staging` or `master`. Read `AGENTS.md` first. Search `docs/architecture.md` with Grep; never read it whole.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/ai-models.md` rules 1-4 (the user's, 2027-01-01; rule 4: nothing else changes and no button or other new UI — the user: "all in the background dont need to add a ui button in the frontend at all"); `docs/done/all-features.md` (rule 4 tests suspended; rule 6: Help pages that name the model, if any, stay right); `docs/done/second-walkthrough-runs.md` (its R rules win).

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".

## Read first

- `src/lib/ai-draft.ts:45` (the one model constant today, `"claude-opus-5-5"`), `src/server/ai-draft.ts` (the request helper the drafts and the scoring share), `src/server/call-scoring.ts` and `src/lib/call-scoring.ts` (4.6; the `model` column in `call_scores` records what scored a call), `src/server/job-list.ts` (the job descriptions shown on Settings → Scheduled jobs), `docs/deployment.md` ("ANTHROPIC_API_KEY" and the 4.6 section), `docs/architecture.md` (grep "claude-opus", "AI email draft (3.7b)", "Call scoring (unit 4.6)").
- The fake Anthropic under `src/app/api/test/anthropic/` must keep working for both models.

## What to build

1. One module (for example `src/lib/ai-models.ts`) exporting the model for each feature: `AI_MODEL_CALL_SCORING` defaulting to `claude-haiku-5-5`, `AI_MODEL_DRAFTS` defaulting to `claude-opus-5-5`, each overridable by an environment variable of the same name (read on the server only). Every request to Anthropic goes through it; no other file names a model id.
2. Call scoring sends with the scoring model; drafts (3.7b and the 3.13 meeting drafts) send with the drafts model. `call_scores.model` records the model used. Check the request helper's settings against Haiku 5.5 (the same adaptive-thinking and structured-output shape is accepted; `max_tokens` unchanged unless the API rejects it) — read the skill file `C:\Users\SHAH\.claude\skills\...` is not available in the cloud, so check against the Anthropic docs if reachable, else keep the shape and say what you could not verify.
3. Where the CRM describes the feature, it names the model in use: the scoring job's description on Settings → Scheduled jobs ("… with Claude Haiku 5.5"), and the drafts' existing notes if they name a model. No button, no new page, no new setting screen.
4. Docs: `docs/deployment.md` (the two variables, their defaults, that the key is shared), `docs/architecture.md` (an "AI models (unit 3.37)" section and the two existing sections updated), `docs/known-limits.md` if anything is left out; a Help page only if one already names the model.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0 (no tests). By hand (`next dev` on 3100, e2e env, fake Anthropic, seeded): a scored call's request to the fake carries model `claude-haiku-5-5` and `call_scores.model` says so; an AI draft's request carries `claude-opus-5-5`; with `AI_MODEL_CALL_SCORING=claude-sonnet-5-5` in the env the next score uses it; Settings → Scheduled jobs names the model. Review per the sandbox notes.

## Out of scope

Any change to prompts, redaction, storage, what the rep sees, or the rate of scoring; any UI beyond the job description text; changing the API key handling.

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
