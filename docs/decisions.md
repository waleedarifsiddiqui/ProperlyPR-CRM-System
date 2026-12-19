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
- One lead per organization for now, but the data model must allow an organization to have several leads later.
- Organizations are imported by CSV, then assigned to reps ("change assigned rep"). Decided 2026-12-19: "every imported lead starts as New". The CSV's Status, Work tab and Next step columns are kept on the record for reference, but the lead's status is always New after import. Workflow: Organizations tab → assign reps → move to first call. Decided 2026-12-19: "import the row with revenue left blank": a CSV row whose Reported revenue value can't be read is imported with revenue empty, not skipped.
- Sample CSVs from the user are in `docs/samples/`. Organizations CSV columns: Organization, EIN, Person name, Contact role, Phone, Working email, Published email candidate, Email allowed?, Permission evidence, Website, Domain, Mailing address, Assigned rep, Focus area, Mission / programs, Reported revenue (USD), Tax period, Research notes, Research source, Work tab, Status, Next step, Due date, Agreed time (ET). The interested-leads CSV has the same columns. Assigned rep is a first name (match to a user; flag if no match). Dates are YYYY-MM-DD. Phones are 10-digit US numbers, sometimes blank. The same phone number can belong to several organizations.

## Statuses (call outcomes)
New · Meeting booked · Interested · Requested more info · Email requested · Not interested · No answer · Not connected · Voicemail · Do not call. "No call-back" means Do not call.
Status changes: JustCall sets the status automatically after a call; the rep can then confirm it or change it at will.
Do not call (decided 2026-12-19): a DNC lead cannot be texted or emailed (done rule), and DNC also blocks calls and export to JustCall. The server refuses all four.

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
