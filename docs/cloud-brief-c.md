# Cloud brief C

Read by cloud worker C (scheduled task "ProperlyPR CRM cloud worker C (on demand)"). The orchestrator rewrites this file before each run.

## Status

Unit **3.5** is assigned: comments with @mentions on a lead's record and slide-over; bell notification only; a mention opens the record read-only to a rep who couldn't see it. Base: `staging` at or after `171e0d3` (pull first; use the head you get). Branch `unit/3.5`. Open questions numbered from **300**.

Your run instructions were written when cloud runs could review; see "Cloud sandbox notes" for what to do instead. Where they disagree with this brief, this brief wins.

## Done rules

`docs/done/comments.md` (all seven rules) and `docs/done/all-features.md` (rule 4 waived below; rule 6 on `docs/guide/` does not apply yet). One clash to know about: comments.md rule 1 says "the time in PKT"; it was written before `docs/done/eastern-times.md`, which the user has since made binding for every time shown ("pick the new R numbered rules over the old ones"). Show comment times the way the rest of the timeline does on staging (US Eastern via `src/lib/time.ts`), and record the clash as open question 300 so the user can confirm.

## Tests: waived by the user (2027-01-01, "no tests at all")

This overrides step 5 of your run instructions and rule 4 of `docs/done/all-features.md` (see `docs/decisions.md`, "Tests waived for the demo-fix batch"). Write no new tests, update none, run none: no Playwright, no `npm test`. Your gate before the review is `npm run lint`, the typecheck (`npx tsc --noEmit` or the project script) and `npm run build`, all passing. Prove each rule by reading the code path and, if you can, by running the app once by hand (describe what you saw); report each as "built, not tested". The review-gate review still happens on the diff; tell the reviewer tests were waived so it judges code and rules, not coverage. Existing tests your change breaks are left in place and listed in your report under "tests now out of date".


## Read first

- `src/components/leads/lead-record-parts.tsx` (the timeline and its entries), `src/components/leads/lead-slide-over.tsx`, `src/components/organizations/organization-record.tsx`, `src/server/lead-access.ts` (`canViewLead`, `canEditLead`: a mention must widen *view* only), `src/server/notifications.ts` and the `NOTIFICATION_KINDS` list in `src/db/schema.ts` (3.2a; add kind `mention` to the enum and the CHECK), `src/components/shell/notification-bell.tsx`, `src/server/events.ts` (`lead.changed`, rule 5), `src/server/leads.ts` (`loadLeadDetail`, visibility), the users list helpers (`src/server/users.ts` or grep `approved`).
- `docs/architecture.md`: grep "timeline", "Notifications", "lead-access", "visibleTo", "lead.changed", "migration". Never read it whole. `docs/known-limits.md`, `docs/decisions.md` (grep "3.5").
- Staging is moving while you work: 3.23 (email sender; touches `lead-record-parts.tsx` and `email-button.tsx`), 3.31 (user emails; Team page; `users` lookups), Run 2 (lead states; `lead-summary.ts`, `leads.ts`, `smart-table.tsx`) and 3.17 will merge during your run. Keep the comment code in its own files (`src/server/comments.ts`, `src/lib/comments.ts`, `src/components/leads/lead-comments.tsx`) and keep the edits to shared files small. Before you push, merge `origin/staging` into your branch and resolve.

## What to build

1. Table `lead_comments` (id, lead_id, author_id, body, mentions as user ids, created_at, edited_at, deleted_at, deleted_by) with a migration numbered after the highest on `origin/staging` when you push (the orchestrator renumbers again at merge if needed). Body plain text, line breaks kept, a sensible maximum (say which).
2. Composer on the record and the slide-over for anyone who can see the lead; "@" opens a picker of approved users (name and email) that works with keyboard and touch; the mention is stored by user id and shown as the name, highlighted. Author edits/deletes own ("edited" shown); admins delete any; a deleted comment leaves a "comment removed" row. Comments appear on the timeline in order with the other entries.
3. Bell notification kind `mention`: "<author> mentioned you on <organization>", once per person per comment, not to yourself, no email; opening it goes to the record scrolled to the comment.
4. Access through a mention (rule 4): a mentioned rep who can't normally see the lead can open the record read-only while the comment exists, sees "You can see this lead because <author> mentioned you", can read everything and write comments, and cannot edit, change status, call, email, text, assign or delete (server-side refusals, not just hidden buttons). Say exactly where the visibility predicate was widened and show that list queries (Organizations, Today, Interested, search) are unchanged, or say why not.
5. Live (rule 5): a new comment publishes `lead.changed` so open records refresh. A comment never changes the lead (rule 6).
6. Phone and desktop widths, no sideways scroll. Update `docs/architecture.md` (a "Comments and mentions (unit 3.5)" section and the migration list) and `docs/known-limits.md`.

## Checks and baselines

Gate: `npm run lint`, `npm run typecheck`, `npm run build`, all exit 0. No tests (waived). Check by hand (test routes, seed, auth stub): rep A comments and mentions rep B on A's lead; B's bell shows it and opens the record read-only with the banner; B cannot change status (try the server action directly too); A edits then deletes the comment and B loses access; admin deletes a comment; the picker and composer at 390px.

## Out of scope

Email or push notifications; formatting or attachments in comments; comments anywhere but a lead's record/slide-over; changing who can see leads in lists; the status engine (Run 2); the email sender (3.23).

## Cloud sandbox notes (learned 2026-12-31 and 2027-01-01)

- `npx playwright install` fails there: the proxy refuses `cdn.playwright.dev`. The sandbox has Chromium build 1243 at `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`; for a manual run, start `next dev` on port 3100 with the env the `webServer` block in `playwright.config.ts` uses, seed with `POST /api/test/seed`, and drive it with a one-off Playwright script in your scratchpad (not a repo test) using that `executablePath`. Do not change the repo's config.
- **Review in the cloud: try once, with a narrowed tool list.** The worker has no Agent tool. One cloud run (D, unit 3.30) started the reviewer successfully with `claude -p --agent review-gate --allowedTools "Read" "Glob" "Grep" "WebFetch" "WebSearch" "Bash(git diff:*)" "Bash(npm run lint:*)" "Bash(npm run typecheck:*)" "Bash(npm run build:*)" < review-request.md` (read-only tools plus the gate commands, nothing broader); runs that asked for an unrestricted `Bash` were refused by the auto-mode classifier as "Undermining Oversight". Try the narrowed form once, in the background, and wait for it. If it is refused, do NOT retry it in another shape: when the gate passes and you have checked the unit by hand, commit on your unit branch with a message starting "<unit> (UNREVIEWED): …", push the branch, and open a **draft** PR to `staging` titled "UNREVIEWED <unit>: <what it does>" whose body is your full report (evidence per done rule, what you saw by hand on desktop and phone widths, files changed, migration number, "tests now out of date", open questions). The orchestrator runs the review gate locally on your branch. If the review did run, act on its verdict as your instructions say and open a normal PR. Never push `staging` or `master`.
- If `staging` moves while you build, you may merge `origin/staging` into your branch and resolve; if another migration took your number, renumber yours (SQL file, snapshot, journal) and say so in the PR.
- `developer.justcall.io`, `help.justcall.io` and `glama.ai` are not reachable from the sandbox.
