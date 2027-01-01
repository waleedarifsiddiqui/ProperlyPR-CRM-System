# Cloud brief D

Read by cloud worker D (scheduled task "ProperlyPR CRM cloud worker D (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.4a** is assigned: duplicate detection for records saved by hand or filled by N8N, raised as Review items for a person to verify, with a "Not a duplicate" memory. This is `docs/done/duplicates.md` rules **1, 2, 3, 5 and 7** only. Rule 4 (the admin merge from the Review item) and rule 6 (tags) are **not** in this unit; they are unit 3.4b, briefed next, so design the Review item so a merge action can be added to it later without changing the data. Base: `staging` at or after `231aa09` (pull first; use the head you get). Branch `unit/3.4a`. Open questions numbered from **310**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/duplicates.md` rules 1, 2, 3, 5 and 7 (read the whole file so 3.4b's rules shape your data) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). Also binding: `docs/done/eastern-times.md` (every time shown is US Eastern; helpers in `src/lib/time.ts`). The user's standing decision: "Flag potential duplicate organizations and move them to the Review section for manual verification. Do not automatically merge them."

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".


## Read first

- `src/server/review.ts` and `src/server/call-review.ts` (Review items: how they are raised, listed, resolved; `review_reason` enum in `src/db/schema.ts`, the `review_items` table and its CHECKs), `src/server/organizations.ts` (hand-add and record edit), the slide-over/record edit actions (`src/app/actions/organizations.ts`, `leads.ts`: "Use as working email"), `src/server/n8n.ts` (N8N fills), `src/server/imports.ts` (1.4's name+domain and 2.3c's `duplicate_phone` checks: leave them as they are, reuse their normalisers if they fit), `src/components/review/*` (the Review page and its item cards), `src/server/events.ts`.
- `docs/architecture.md`: grep "Review (first version", "duplicate_phone", "Sorting out calls on Review", "N8N", "normalis", "migration". Never read it whole. `docs/known-limits.md`, `docs/decisions.md` (grep "duplicate", "3.4").
- Staging is moving while you work: 3.23, 3.31 (Team page, `users`), Run 2 (lead states; `leads.ts`, `lead-summary.ts`), 3.17, 3.19a, 3.3 (assignment; `imports.ts`, `n8n.ts`, hand-add) and 3.5 (comments; timeline) will merge during your run. Keep the detection in its own module (`src/server/duplicates.ts`, `src/lib/duplicates.ts`) called from the save paths with one line each, so the merges stay small. Before you push, merge `origin/staging` into your branch and resolve.

## What to build

1. Normalisers in `src/lib/duplicates.ts` (pure, browser-safe): email (trim, lower-case), website domain (scheme, "www.", port, path, query dropped; lower-case; punycode left alone), organization name (case, punctuation, whitespace runs and the suffixes LLC, L.L.C., Inc, Inc., Corp, Corporation, Co, Company, Ltd, Limited removed), state (the two-letter code the records use). Say what happens with empty values (an empty field never matches).
2. `checkForDuplicates(tx, organizationId)` in `src/server/duplicates.ts`: after a hand save (record edit, slide-over edit, "Use as working email", Add organization) or an N8N fill, compare the saved organization with every organization outside Trash on the three signals of rule 2 (email: working email or any published candidate; domain; normalised name + state, with name + city shown as the stronger match when it also holds). Use indexed SQL, not a scan in JavaScript; add the indexes you need in the migration. Phone matches stay with 2.3c.
3. Review items: new `review_reason` value `possible_duplicate`, one open item per unordered pair (store the pair as `(least id, greatest id)` with a unique partial index on open items), the item listing every matched signal and both organizations with their key fields side by side (name, city/state, domain, working email, rep, status, lead count). Raising an item for a pair that already has an open one adds the new signal to it instead. Who sees it: the same visibility rules as other Review items (grep how 2.3c's `duplicate_phone` is scoped). Resolving as **"Not a duplicate"** closes the item and remembers the pair with the signals that were present, so the pair is not raised again unless a *new* signal appears (a table `duplicate_dismissals` or similar). The item also offers "Open" for each record. Do not build Merge; leave an obvious place for it (3.4b) and say where.
4. Migration numbered after the highest on `origin/staging` when you push (the orchestrator renumbers at merge if needed): the enum value, the dismissal table, the pair columns/indexes.
5. Rule 5: nothing merges, nothing is deleted, reps cannot merge (there is no merge yet; make sure nothing you add changes either record).
6. Phone and desktop widths, no sideways scroll on the Review item. Update `docs/architecture.md` (a "Duplicate detection (unit 3.4a)" section under Review and the migration list) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand (test routes, seed): add an organization whose domain matches a seeded one (item raised, one signal); edit its name to match the other's name and state (same item, two signals); "Not a duplicate" then edit again with no new signal (no item); edit to add a matching email (new item, email only); a rep and an admin; the item at 390px. Measure the check on the seeded data set and report the query time.

## Out of scope

Merge (rule 4) and tags (rule 6): unit 3.4b. The import's own duplicate checks (1.4, 2.3c). The status engine and lead states (Run 2). Comments (3.5), assignment (3.3).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
