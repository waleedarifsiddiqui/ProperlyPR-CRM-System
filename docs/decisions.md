# Product decisions

Decisions the user has made about the ProperlyPR CRM, recorded by the orchestrator. These are not done rules (those are in `docs/done/`), but every unit must respect them.

## Purpose
A CRM for the ProperlyPR sales team, replacing a broken older CRM. Organizations are found by research/scraping (N8N or AI), imported by CSV, assigned to reps, called through JustCall, and moved forward depending on whether they are interested. Started for nonprofits, but must work for any kind of organization (e.g. plumbers), so nonprofit-only fields (EIN, reported revenue, tax period, IRS focus-area code) are optional and there is a general industry/category field.

## Stack
- Postgres (production).
- Env var names: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (the user's .env uses these names), AUTH_SECRET, INITIAL_ADMIN_EMAILS, DATABASE_URL (optional locally). Hosting is decided later. Code goes to GitHub: https://github.com/waleedarifsiddiqui/ProperlyPR-CRM-System.git (push only when the user asks). Decided 2026-12-19: one git commit per unit, made by the orchestrator as soon as the unit passes review ("commit to git after every feature is built"). Units 1.1, 1.2 and 1.2b were built on one uncommitted tree before this rule existed, so they land in one commit together.
- Start fresh: no data is migrated from the old CRM.
- UI follows the frontend-design skill at `~/.claude/skills/frontend-design/SKILL.md`.

## Access
- Sign-in/sign-up only with a properlypr.com Google Workspace account (see done rules), and a new user needs admin approval before getting in.
- Roles: Admin and Rep. First admins (decided 2026-12-19): waleed@properlypr.com, hunza@properlypr.com, social@properlypr.com. They are set in the INITIAL_ADMIN_EMAILS env var and become approved admins on first sign-in. Admins can add admins, add/remove users and change permissions.

## Organizations and leads
- One lead per organization for now, but the data model must allow an organization to have several leads.
- Organizations are imported by CSV, then assigned to reps ("change assigned rep"). Decided 2026-12-19: "every imported lead starts as New". The CSV's Status, Work tab and Next step columns are kept on the record for reference, but the lead's status is always New after import. Workflow: Organizations tab → assign reps → move to first call. Decided 2026-12-19: "import the row with revenue left blank": a CSV row whose Reported revenue value can't be read is imported with revenue empty, not skipped.
- Sample CSVs from the user are in `docs/samples/`. Organizations CSV columns: Organization, EIN, Person name, Contact role, Phone, Working email, Published email candidate, Email allowed?, Permission evidence, Website, Domain, Mailing address, Assigned rep, Focus area, Mission / programs, Reported revenue (USD), Tax period, Research notes, Research source, Work tab, Status, Next step, Due date, Agreed time (ET). The interested-leads CSV has the same columns. Assigned rep is a first name (match to a user; flag if no match). Dates are YYYY-MM-DD. Phones are 10-digit US numbers, sometimes blank. The same phone number can belong to several organizations.

## Statuses (call outcomes)
New · Meeting booked · Interested · Requested more info · Email requested · Not interested · No answer · Not connected · Voicemail · Do not call. "No call-back" means Do not call.
Status changes: JustCall sets the status automatically after a call; the rep can then confirm it or change it at will.
Do not call (decided 2026-12-19): a DNC lead cannot be texted or emailed (done rule), and DNC also blocks calls and export to JustCall. The server refuses all four.

## Interested list (decided 2026-12-19)
Shows leads in Interested, Meeting booked, Requested more info and Email requested (user: "YES" to including the last two; built in 1.7).

## Sections (modelled on the old CRM's sidebar)
Today, Overview, Organizations, Interested leads, Calls, Sales Analytics, Sales Dialer, Emails due, Sales inbox, Meetings, Nurture (follow up after ~90 days), Review (records needing attention, with a reason: wrong number, duplicates, CSV rows to review), Do Not Call, Trash (soft delete), Forecast, Settings. Lists have search, filter by work tab and rep, bulk select, Download CSV. Times are shown in US Eastern.

## Phases
1. Foundation: app setup, sign-in with admin approval, admin user management, Organizations (CSV import, assign reps), Interested leads, lead record with manual status changes and do-not-call, Review, Do Not Call, Trash, Today, pipeline; mock data; push to GitHub.
2. JustCall: dispositions update the CRM automatically; Calls tab; transcripts, AI notes and recordings on the lead; Export to JustCall; secure endpoint for N8N to push notes. A phone number matching several organizations is listed for reps and admins to sort out. A call whose number matches no lead is also listed for admins and reps to sort out (decided 2026-12-19).
3. Overview, Sales Analytics, Forecast.
4. Emails due, Sales inbox, email and Twilio SMS from the lead record with message history.
Later: Meetings, Nurture.

## Open questions (do not decide these; ask the orchestrator)
- Email sending provider (phase 4).

## JustCall (decided 2026-12-19)
- Rep matching: a JustCall call is attributed to the CRM user whose email equals the JustCall agent email. The user confirmed reps sign in to JustCall with their work addresses: "yes they use their properlypr.com emails". No per-user JustCall email field is needed; unmatched agent emails leave the call unattributed and its review item admin-only.
- The JustCall API key and secret live in the developer's `.env` (`JUSTCALL_API_KEY`, `JUSTCALL_API_SECRET`) and go to Railway only when unit 2.4 needs them; the webhook secret (`JUSTCALL_WEBHOOK_SECRET`) is issued when the webhook URL is registered after unit 2.1. Values are never written into the repo or chat.

## Permissions (decided 2026-12-19)
The user: "I want to make sure that sales rep have the ability to upload spreadsheets delete and etc not just admins" and "look at other crms and see what a sales rep can and cant do with it and do that for me"; approved the matrix below ("yes"). Modelled on HubSpot, Pipedrive, Close, Zoho and Salesforce: a rep works their own and unassigned records, can create and import, deletes single records but not in bulk, cannot move records between owners, and never touches users, settings or compliance flags.

Every approved rep can:
- See, search and filter their own and unassigned leads.
- Add an organization by hand (unit 1.7).
- Import CSV spreadsheets (unit 1.6).
- Edit organization details and lead fields on their own and unassigned leads (unit 1.6 extends from assigned-only to unassigned too).
- Change status, add notes and mark do-not-call on their own and unassigned leads.
- Claim an unassigned lead for themselves ("assign to me", unit 1.6); reassigning between reps still needs the per-user "Can assign reps" switch.
- Bulk status changes on their own leads.
- Delete single organizations/leads they can edit to Trash, and restore what they deleted themselves (unit 1.7).
- Download CSV of what they can see; Export to JustCall (phase 2) follows the same rule, minus do-not-call leads.
- Resolve review items on their own leads.

Admins only:
- Reassign leads between reps (or reps with "Can assign reps").
- Bulk delete; restore anything anyone deleted.
- Clear do-not-call.
- Merge duplicates (later).
- See all import batches, and other reps' organization names in shared-phone review items.
- Users, approvals, roles, settings, integrations and API keys.

Nobody from the UI: permanent deletion (soft delete only).
## Hosting
- Decided 2026-12-19: team test site on Vercel (account waleedarifsiddiquis-projects, auto-deploy from GitHub master) with Postgres on Railway (ProperlyPR workspace). See architecture.md, Database in each environment. Long-term hosting still open.
