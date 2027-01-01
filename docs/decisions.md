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
- Email sending provider: answered 2026-12-19 (Google Workspace for individual emails, Instantly for campaigns; see the second-batch decisions below).
- (answered 2026-12-19, see the second-batch decisions) the CSV import's exact-key update stays as built.

## JustCall (decided 2026-12-19)
- Rep matching: a JustCall call is attributed to the CRM user whose email equals the JustCall agent email. The user confirmed reps sign in to JustCall with their work addresses: "yes they use their properlypr.com emails". No per-user JustCall email field is needed; unmatched agent emails leave the call unattributed and its review item admin-only.
- Confirmed again 2026-12-19 after the first live delivery showed the user's own JustCall login (hunza@) differing from their CRM login (social@): "each person's JustCall login email must equal their CRM sign-in email". No mapping field will be built; people whose addresses differ sign in to the CRM with the JustCall address or change the JustCall login.
- The JustCall API key and secret live in the developer's `.env` (`JUSTCALL_API_KEY`, `JUSTCALL_API_SECRET`) and go to Railway only when unit 2.4 needs them; the webhook secret (`JUSTCALL_WEBHOOK_SECRET`) is issued when the webhook URL is registered after unit 2.1. Values are never written into the repo or chat.

- Missed inbound calls (decided 2026-12-19; the user answered "yes" to the orchestrator's proposed rule after the JustCall call log showed about 140 unanswered inbound calls to the Main Line in one week): outbound calls and answered inbound calls that match no lead create a Review item (as built in 2.1); missed or unanswered inbound calls that match no lead are stored and shown in the Calls section (with a "Missed" filter so someone can call back) but create no Review item; a missed inbound call that matches a lead gets a timeline entry "Missed call from …" on that lead. Confirmed after 2.3b (user, 2026-12-20: "both are fine as is"): a missed inbound call that matches several leads also creates no Review item (listed on Calls with a "Matches several organizations" chip), and a disposition on a do-not-call lead still changes its status while the flag and the outreach block stay (2.1 behaviour).
- Disposition codes are namespaced by JustCall list ("ProperlyPR Sales: No Answer"); the mapping strips the list prefix. The full list (user's screenshot of JustCall Settings → Call Dispositions, 2026-12-19) and the mapping, decided 2026-12-19 (the four marked * were the orchestrator's recommended options, picked by the user from a four-way choice):
  - No Answer → No answer
  - Voicemail Left → Voicemail
  - Callback Requested → Requested more info * (changed to → Callback requested by `docs/done/follow-up.md` rule 8, approved by the user 2026-12-30; built in unit 3.7a-1)
  - Connected - Follow-Up → Requested more info *
  - Interested / Qualified → Interested
  - Appointment Booked → Meeting booked
  - Not Interested → Not interested
  - Wrong / Bad Number → Not connected, plus a "wrong number" Review item so someone fixes or removes the phone *
  - DNC Request → Do not call (sets the do-not-call flag; only an admin can clear it)
  - Disqualified → Not interested *
  - Email Requested → Email requested
  - Pipedrive: Call → no status change, timeline note only
  Any code not in this list → no status change, timeline note only (as built in 2.1).

## Decisions of 2026-12-19, second batch (user's words)

The user sent these as one message ("Please proceed based on the following decisions"). Each bullet is the user's text verbatim; the orchestrator's reading follows the list.

- Email Provider: Use Google Workspace for individual emails and Instantly for automated email campaigns.
- File Storage: Please determine and implement a secure, reliable and cost-effective file storage solution.
- Development Priority: Complete the JustCall integration before implementing tasks, reminders and notifications.
- Duplicate Organizations: Flag potential duplicate organizations and move them to the Review section for manual verification. Do not automatically merge them.
- Duplicate Do Not Call Numbers: Move organizations with matching Do Not Call numbers to the Review section. Prevent outreach until the issue has been resolved.
- Removing Do Not Call: When an administrator removes a Do Not Call restriction, retain the lead's previous status rather than resetting it to New.
- Manually Created Leads: Organizations manually created by sales representatives should remain unassigned by default.
- Restoring Deleted Records: Bulk restoration should remain admin-only. Sales representatives should still be able to individually restore records they deleted themselves.
- Reviewing Manually Added Leads: Manually added organizations should undergo the same duplicate detection and data validation checks as organizations imported through spreadsheets. Any identified issues should appear in the Review section.

Orchestrator's reading (not the user's words):
- Email: individual email from the lead record goes through the rep's own Google Workspace mailbox (Gmail API); campaigns and sequences are Instantly's job (roadmap phase 2b). Closes the "email sending provider" question.
## Instantly (phase 2b), answers of 2026-12-20 (user's words in quotes)

Asked by the orchestrator before unit 2.7; the user chose phase 2b over 3.1 ("phase 2b").

- Plan: "we have hypergrowth". So Instantly's webhooks are available and 2.7 uses them (polling only as a fallback).
- Status on a real reply: the orchestrator proposed Email requested ("a reply can be 'no thanks'; a rep upgrades it to Interested after reading"), with Instantly's own "interested" label mapping to Interested. User: "yes do that".
- Where replies are answered from: the orchestrator proposed Instantly's mailbox for campaign threads (the address that sent the campaign) and Google Workspace for everything else. User: "sure".
- Campaigns shown on "Add to campaign": "if a campaign is shared between two reps show them that if not then individual, admins assign it". Orchestrator's reading: a campaign has assigned reps, set by admins in the CRM; a rep sees the campaigns assigned to them (shared or individual); admins see all.
- API key: `INSTANTLY_API_KEY` in `.env` and the hosts' variables only, never in the repo.
- After 2.7 (2026-12-20): stop-reply detection stays as built, user: "a" (a reply counts as a stop request only when its own words are a stop request; Instantly's own unsubscribe event is the main signal). Full address-level suppression (an address that unsubscribed on one lead marking any lead added later with it): user: "fo the full addressl level suppression late but make a note of it and everything else like this across the app." Orchestrator's reading: deferred, and every deferred fix and known limit is now tracked in one place, `docs/known-limits.md`. Unit 2.8 still refuses adding such an address to a campaign.

## Email from the CRM (2026-12-20, user's words)

Prompted by the `mailto:` link opening a browser chooser and a personal Gmail account on the user's machine:

- "can you make it so that the email is sent via the app itself and not through an external browser?"
- "and this rule, are you following it? Use Google Workspace for individual emails and Instantly for automated email campaigns. i was able to send an email from a personal gmail instead of the google workspace one, give reps the choice if they want to send an email via the instantly or through their google workspace account and anything else isnt accepted."

Orchestrator's reading: the `mailto:` links (unit 1.5) do not enforce the 2026-12-19 email-provider decision, since the browser hands the address to whatever mail client is configured. A new unit (roadmap 2.10, pulling 5.2 forward) replaces them with in-app sending: a compose box on the record that sends through the signed-in rep's own properlypr.com Google Workspace mailbox (Gmail API, the same Google sign-in with an added send permission), or "Add to Instantly campaign" (unit 2.8); no other channel is offered, and the `mailto:` links are removed. Done rules in `docs/done/email.md` once the user approves them.
- File storage: the choice is delegated to the orchestrator; the pick and its reasons are in roadmap unit 3.6 and will be confirmed with the user when that unit is briefed.
- Priority: phase 2 (JustCall) finishes before 3.1 Tasks and reminders and 3.2 Notifications; the "pull 3.1/3.2 forward" question is closed.
- Duplicates: a potential duplicate is a Review item for a person to verify; the CRM never merges on its own. Open point for the user: the CSV import (1.4) treats a row with the same EIN, or the same name and domain, as the same organization and updates it in place (filling empty fields only). Asked 2026-12-19 after a comparison with HubSpot, Salesforce, Pipedrive, Close and Zoho (all update the existing record on an exact unique-key match and reserve "duplicate" for partial matches), the user chose option "a": keep as built. So: an exact match (same EIN, or same name and domain) updates the existing organization in place, filling empty fields only, never clearing do-not-call, never changing the rep; a partial match (same name only, same domain only, same phone, or an EIN match with a different name) is never merged and becomes a Review item (units 2.3c and 3.4).
- Shared phone with a do-not-call lead: this settles the 1.7 open question. A hand-added or imported organization whose phone matches a do-not-call lead gets a Review item, and while that item is open the server refuses calls, Export to JustCall, email and SMS for it. Built in roadmap unit 2.3c, before Export (2.4) and click-to-call (2.6). Extended 2026-12-20 (user chose "a" from the orchestrator's two options after the 2.4 review found the gap): marking a lead do-not-call also creates a `dnc_phone` Review item for every other lead outside Trash that shares its phone, pausing their outreach until each item is resolved; clearing the flag does not undo those items. Built in unit 2.4b. Confirmed after 2.4b (user, 2026-12-20: "1) a keep as is"): the paused lead's timeline note is written in the name of the person who marked the other lead, so that lead's rep can see the name on the timeline and in Today's changes, while Review still hides it from them; no organization name is shown. Extended again 2026-12-20 (user chose "b" from the orchestrator's two options after the 2.5 review found the gap): when a lead that is already do-not-call gets a phone number (hand edit, CSV import or N8N) that another lead outside Trash has, those other leads are paused the same way, with the same Review item. Roadmap unit 2.4d.
- Clearing do-not-call keeps the lead's previous status (1.7 set it to New unless already open; changed in 2.3c).
- An organization added by hand by a rep is unassigned by default; the rep can still claim it ("Assign to me"). 1.7 defaulted it to the rep adding it; changed in 2.3c.
- Restore: already as built in 1.7 (reps restore their own deletions one at a time; bulk restore is admin-only). No change.
- Hand-added organizations run the import's duplicate and validation checks and their issues become Review items (1.7 only warned; changed in 2.3c).
- Confirmed after 2.3c (user, 2026-12-20: "both are fine as is"): Download CSV keeps including leads whose outreach is paused by a `dnc_phone` item (only do-not-call leads are left out; a download is not an export to JustCall), and a rep cannot resolve Review items on an organization they added unassigned (the 1.4 rule stays: admins or the assigned rep; the rep can "Assign to me" first or use "Mark do not call").
## Phase 2 open questions, answered 2026-12-21 (user's words in quotes)

Saved verbatim in `docs/done/phase2-followups.md` (rules for units 2.11 to 2.13).

- A rep's call to an unassigned lead claims it: "sure but do give the option to unassign to the admin if not already present" (2.11; the bulk bar already has "Nobody (unassign)", the record and slide-over must too).
- A call to a do-not-call lead raises a Review item as well as the note: "yes" (2.11).
- A lead marked do-not-call, paused or trashed after export or campaign add is removed from JustCall and from the Instantly campaign automatically: "yes" (2.12).
- Stop-reply detection as built: "yes". Do-not-email does not block calls: "sure".
- "Check Instantly" cooldown: "add cooldown for sure" (2.13).
- One Email entry point with a Google / Instantly choice: "that might get confusing or someone in a hurry might click on instantly instead of workspace so two buttons" (not built; two buttons stay).
- One-click "Use as working email": "yes" (2.13).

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

Confirmed 2026-12-19 (second batch): bulk restore stays admin-only and reps restore their own deletions one record at a time; organizations a rep adds by hand are unassigned by default.

## Hosting
- Decided 2026-12-23: no staging environment on Railway. The user, on finding it gone from the Railway project: "go without staging since it was costing us money to host on railway we can test on localhost". Units are still committed on the `staging` branch and released to `master` when the user says so; testing before a release is on localhost (`npm run dev` against the embedded database, or `DATABASE_URL` pointing at a local Postgres). The staging rows in `docs/deployment.md` describe a site that no longer exists.
- Decided 2026-12-19: team test site on Vercel (account waleedarifsiddiquis-projects, auto-deploy from GitHub master) with Postgres on Railway (ProperlyPR workspace). See architecture.md, Database in each environment. Long-term hosting still open.

## Scheduled jobs (decided 2026-12-24)

- Decided 2026-12-24: timed work (the past-due notification at the US Eastern midnight and the 30-day deletion of read notifications, unit 3.2b) runs from a timer inside the app, started from `src/instrumentation.ts`, not from a Railway cron service or an outside clock calling a URL. User's words: "go with the in-app timer", after the orchestrator laid out the three options. Consequences (orchestrator's wording): nothing to configure on Railway; every job must be safe to run twice (deploy overlap, a future second replica), with once-per-lead enforced in the database; a catch-up run at startup; a "last run" indicator and an admin-only "Run now" so the timer can be seen working and tested without waiting for midnight.

## Instantly on the back burner (2026-12-24, user's words)

- "we are thinking of moving away from instantly so we need to find another service that does what instantly does so i will need to take instantly out so put it on the back burner for now and focus on the email". Consequence (orchestrator's wording): no new Instantly work is planned; the Instantly integration (phase 2b) stays as built until the user names the replacement; new units should not add to it. Said when asked whether the hunza.k@properlypr.com sender rule should also cover Instantly campaigns.

## Two Hunza addresses (2026-12-24, user's words)

- "there are two emails but are valid and important,  hunza.k@properlypr.com is important that is how the crm is going to send all its emails to clients/leads/orgs and where we will recieve their emails and hunza@properly.com is another admin email." Orchestrator's reading: hunza.k@properlypr.com is the shared outbound mailbox (unit 2.15) and the inbox for replies; hunza@properlypr.com (the user wrote "properly.com") is Hunza's personal admin login and her JustCall agent email. Both are approved CRM admins; neither is a mistake. The CRM does not read the replies yet (shared-sender.md rule 4); reading them into the timeline would be a new unit.

## Priorities of 2026-12-30 (user's words)

- "start working on the sales dialer immediately as well as replies in the crm make that the next priority. and then start building the follow up system". Orchestrator's reading: queue is 2.16 Sales Dialer → 5.4 Replies into the CRM → the follow-up system (new units, source in `docs/follow-up-system.md`) → 3.2b. Since 5.4 now comes before 3.2b, the in-app timer (decisions.md "Scheduled jobs") is built in 5.4 and 3.2b reuses it. The user's meeting notes narrow the follow-up system's first release to "Step one and step two treated as essential" (after a cold call; when they say yes); proposal track, voice drops, AI email drafting and SMS are later.

## Codebase audit (2026-12-30, user's words)

- "audit after 5.4", after asking "is everything being built properly? i dont want this vibecoded". Orchestrator's reading: before unit 3.7a starts, a fresh reviewer not tied to any unit audits the whole codebase, security (sign-in, permissions, token handling, webhooks, secrets) and correctness of the choke points (lead writes, review items, removals, email sending, the new timer), and the findings go to the user as a list; fixes are then planned as units with the user's say. No feature work runs during the audit.
- Changed the same day: "do audit after the app is built end of phase 5". The audit moves to the end of phase 5 (after 5.6 Meetings), not before 3.7a. Queue: 5.4 → 3.7a → 3.7b → 3.7c → 2.17 → 3.2b → the rest of phases 3 to 5 → audit.
- Changed 2026-12-31: "the audit and design pass take them out that is after everything is built and we can do that after people have been using it". Then "put both of them at the end of the roadmap". Units 5.7 and 5.8 become 7.1 and 7.2 in a new Phase 7 "After launch" at the end of the roadmap; they run after phases 3 to 6 are built and the team has been using the app.

## Front-end design skill (2026-12-30, user's words)

- "per unit now and then a design pass once all is built", after being told the `frontend-design` skill is installed. Orchestrator's reading: from 3.7a on, every worker brief that touches a screen tells the worker to load the `frontend-design` skill before building new UI, within the project's existing theme and components; a separate design-pass unit (5.8, after the 5.7 audit) reviews the whole app's visual system against a direction the user picks, with its own done rules.
- Changed 2026-12-31 (see Codebase audit above): the design pass becomes 7.2 at the end of the roadmap with the audit (7.1), after people have been using the built app. The per-unit skill use from 3.7a on stays.

## Replies into the CRM, blocked unit (2026-12-31)

- Unit 5.4 failed two reviews in a row (review 1: Reply could email a do-not-call person's address, fixed and confirmed by review 2; review 2: an email containing U+0000 makes the Postgres insert fail every minute and the poll never moves past it, so later replies are never stored). The orchestrator put three options to the user: (1) strip control characters only; (2) strip them and set aside a message that fails 3 runs in a row, with an admin-visible Review item naming it, moving the poll past it; (3) also fold in the reviewers' notes (Reply's unsubscribed wording, the Settings "Sending email works" state after a token failure during a poll, indexes on the two `gmail_message_id` columns inside migration 0027). Orchestrator recommended 2 + 3.
- User: "go ahead". Orchestrator's reading: option 2 + 3, built by the same worker, then a fresh review; the fail count restarts at zero. Rule 2 of `docs/done/email-replies.md` ("nothing missed") is read as kept when a message the CRM cannot store is set aside with a Review item an admin can see.

## Phase 3 rules and the JustCall units (2026-12-31, user's words)

- Asked "is there a way we can have everything justcall does in the crm?"; shown the split between JustCall as the phone engine and what the CRM can surface, chose "stop opening it" (keep JustCall underneath, bring SMS, inbound caller card and team analytics into the CRM) over replacing JustCall with Twilio. Then "let's decide rules for phase 3 now and put justcall units after phase 3". Roadmap: 3.8 SMS (absorbs 5.3) and 3.9 Inbound calls after 3.6; 4.3 carries the team analytics. Their rules are written when they are briefed.
- Phase 3 rules chosen by option label (orchestrator's questions): 3.3 "Import, hand-add, N8N, plus a button" and "Round-robin among active reps" (only round-robin; work tab, industry and state were offered and not chosen); 3.4 signals "Same email address", "Same website domain", "Same name and state", "Same name and city", merge "Admin picks the survivor; its values win, the other fills blanks"; 3.5 "Bell only" and "The mention opens that record to them, read-only"; 3.6 "Cloudflare R2, 25 MB/file, docs+images" and "The uploader and admins". Rules files: `docs/done/lead-assignment.md`, `duplicates.md`, `comments.md`, `files.md`.

## Rules for phases 4 to 6 and the JustCall units (2026-12-31, user's words)

- "let's set rules for all the phases and do we have an analysis tab for all the reps? who is doing good etc" (answer: not yet, it is 4.2/4.3/4.5). Chosen by option label: 3.8 "The rep's own JustCall number", "Mark do-not-text, keep calls and email allowed"; 4.3 all four metric groups; 4.2/4.3 "Admins see everyone; reps see only themselves"; 4.5 "Calls per day", "Meetings booked per week", "Deals won per month", "Revenue per month" and, after "look online at how other sales companies do this in their crm and give me more ideas", all four extras (pace + team goal, leaderboard + streaks, contests, scorecard + needs-help + ramp); 4.1 "From the status, admins set the % per status"; 4.4 "Monthly, by expected close date, per rep and team"; 5.1 "A team inbox: admins all, reps their leads' replies"; 5.2 "Admins write templates; reps have personal snippets"; 5.6 "Each rep's own calendar"; 6.1 "Status or rep changes → notify / create task / add tag" only; 6.3/6.4 "Admins see all, kept forever; export = every table as CSV in a zip"; 5.5 "SMS steps inside tracks + stop-on-reply"; 6.2 "Read API + a few webhooks, admin-made keys"; 4.2 all four panels. Rules files: `docs/done/sms.md`, `inbound-calls.md`, `reporting.md`, `inbox-templates.md`, `cadences.md`, `meetings.md`, `platform.md`. Celebrations (reporting.md rule 16) are the orchestrator's addition from the research, to be struck if unwanted.

## Gap check additions (2026-12-31, user's words)

- Asked "what else does a sales team crm have?"; shown fourteen items not on the roadmap with a recommendation to add four; user: "add 1 and 2 3 4". Added: 3.10 several contacts per organization, 3.11 call scripts and talk tracks (both after 3.9), lead source and attribution inside 4.3, 4.6 AI call scoring and coaching. The other ten stay on Later or out (open/click tracking and bulk email stay excluded).

## Blocked units while the user is away (2026-12-31, user's words)

- "dont pause the pipeline after 2 fails for now work with your best judgement to fix it til i am back and tell me what went wrong so i can know and maybe do it differently". Orchestrator's reading, until the user is back: when a unit fails two reviews in a row, the orchestrator picks the fix itself from the options it would have put to the user, sends it to the worker, and the fail count restarts; the choice and both reviews' findings are written up for the user (in `docs/internal/unit-timings.md` and the report when they return). The done rules themselves are still not changed by the orchestrator: if a rule cannot be met at all, that unit waits and the next independent one runs.

## Board layout (2026-12-31, user's words)

- "i dont like that they go off the page and i have to slide all the way to right make them into rows and columns 9x9? what would you suggest? dont you have the frontend skill did you not use it here?" Answer: the board predates the per-unit skill rule (1.2b, 2026-12-19); 3.7a-1 only added columns and flagged it (open question 57). Three layouts offered; user: "1" (fit to width, parked statuses collapsed), then "show me a mock up of how it would look and use frontend skill moving forward", then on the mockup "okay do it". Unit 1.2c, after 3.7a-2; rules `docs/done/board-layout.md`; from here every brief that touches a screen requires the `frontend-design` skill, and the orchestrator's own mockups go through it.

## Step-due notifications and the overdue digest (2026-12-31, user's words)

- Asked "after three days the leads automatically move to their next steps according to the diagram correct? with notifications for the reps to follow up and or it shows up on their dashboard to follow up on?". Answer: steps appear on Today and the bell on their due day; the status moves only on a logged outcome or at the end of a track, never on the calendar. Orchestrator proposed a bell notification at the step's due time and a daily admin digest of overdue steps per rep, in 3.2b; user: "sure". Rule 9 of `docs/done/notifications.md`.

## Board layout committed with the width question open (orchestrator, 2026-12-31, while the user was away)

Standing instruction from the user (2026-12-31): "dont pause the pipeline after 2 fails for now work with your best judgement to fix it til i am back and tell me what went wrong so i can know and maybe do it differently"; "okay going to sleep keep everything running".

What happened: unit 1.2c passed its review gate (PASS WITH NOTES) and meets `docs/done/board-layout.md` as written. Building it showed that rule 1's 160 px minimum per column, with the Parked rail and the app's 15rem sidebar, means the seven default pins only appear as columns in a window about 1816 px wide; on 1366–1680 px laptops the default board is the one-status list with a line telling the person to unpin some statuses (open question 68).

Orchestrator's reading (not the user's words): the rules file is the user's; I did not change it or ask the worker to build around it. I committed the unit on `staging` (`6eaac98`), not to production, and put Q68 first in the report for the user's return. My recommendation to the user: amend rule 1 so that when the window is too narrow for every pin, the rightmost pinned statuses fold into the Parked rail until the rest fit, and the one-status list is only for phones; alternatively lower the minimum column width to about 130 px. Either is a small follow-up unit once the user decides.

## Board width: fold pins into the rail (user, 2026-12-31)

Open question 68: the seven default pins needed a window about 1816 px wide; narrower windows showed the one-status list. Offered three ways out (fold the rightmost pins into the rail; lower the 160 px minimum; drop the room kept for an opened parked status), the user said: "do 1".

Orchestrator's reading: rules 1 and 3 of `docs/done/board-layout.md` amended with folding text (marked as the orchestrator's wording in the file); the list is phone-only; the user's pins are never changed by folding. Built as unit 1.2d after 3.7b.

## AI drafts for every follow-up email (user, 2026-12-31)

Shown the five default follow-up templates from 3.7a-2, the user said: "ideally i want the ai to compose the email after looking for the chat". Asked which emails the AI should compose (all five; only email 1 as rule 9 says; emails 1 and 2), the user chose "All five emails".

Orchestrator's reading: rule 9 (3.7b, email 1 from the call transcript) stands; a new rule 9a in `docs/done/follow-up.md` extends the same drafting to the second Email requested email and the Nurture 30/60/90 emails, using the lead's transcripts, sent emails and replies, with templates as the fallback when there is no transcript. Built as unit 3.7b-2 straight after 3.7b, before 1.2d, because the user called AI drafting a priority. The 3.7b worker was not interrupted; its scope stays rule 9.

## Files storage: Railway Storage Bucket, not Cloudflare R2 (user, 2026-12-31)

Asked for the R2 setup steps, then "give me a rundown why cloudfare is a good choice? or why not do railway since we already have the accoubt". Shown the comparison (R2: separate failure domain and bill, longer durability record, per-bucket tokens; Railway: one account and bill, same price, private-only, young and built on Tigris, access suspended if the plan's credit runs out), the user said: **"go with railway for now"**.

Orchestrator's reading: rule 1 of `docs/done/files.md` now names a Railway Storage Bucket in the CRM's own project; rule 7 follows. The variable names are generic S3 ones (`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, optional `S3_REGION`) — the orchestrator's choice, so "for now" can become R2 or anything S3-compatible later without a code change. The earlier offer of a cheaper provider comparison stands if the user wants it revisited.

## Twilio is going; SMS unit 3.8 moved up (user, 2026-12-31)

The user: **"we will be replacing trillio"** (Twilio). Asked what Twilio does for them today (rep texts only or automated texts; a shared inbound number; anything beyond SMS; 10DLC status) — not yet answered. Then "can u send sms on justcall?" → yes, via JustCall's SMS API, built by unit 3.8; offered to move 3.8 to right after 3.2b; the user: **"sure"**.

Orchestrator's reading: build order is now 1.2d → 3.7c → 2.17 → 3.2b → **3.8** → 3.3 → 3.4 → 3.5 → 3.6 → 3.9 → 3.10 → 3.11. `docs/done/sms.md` is unchanged (rule 6 "nothing automatic" and rule 7 "no shared number" stand until the user answers the Twilio questions). The user was told US A2P 10DLC registration of the JustCall numbers is theirs to start now so texting delivers when 3.8 ships.

## SMS unit 3.8 on hold (user, 2026-12-31)

After the JustCall-vs-Twilio SMS cost comparison (JustCall: 500–1,000 segments per user included, then $0.025 a segment; Twilio about $0.012–0.013 a segment; the break-even near 4,000–5,000 texts a month), the user: **"hold on the sms texting unit til i have confirmed how many thousand sms we send"**.

Orchestrator's reading: 3.8 is not briefed until the user lifts the hold; the rest of the queue runs on without it (3.7c → 2.17 → 3.2b → 3.3 → 3.4 → 3.5 → 3.6 → 3.9 → 3.10 → 3.11). 3.9 (inbound calls) does not depend on 3.8. The monthly SMS volume decides the provider (JustCall below roughly 4,000 a month; above that, Twilio or Telnyx by API, which would change rules 1, 2 and 7 of `docs/done/sms.md`) — the rules file is unchanged until then.

## Track 2 judgement calls kept as built (user, 2026-12-31)

Shown open questions 95 (no AI drafts for the five meeting emails), 96 (a callback's agreed time stands in for the meeting time until the rep sets the real one, when Meeting booked arrives without a time) and 100 (an unanswered call during the Meeting booked track leaves the track running while the lead's status shows No answer), each with the orchestrator's recommendation to change it, the user said: **"keep all three"**.

Orchestrator's reading: the behaviour built by 3.7c stands on all three points; rules 9a and 10 of `docs/done/follow-up.md` are unchanged; no 3.7c-2 unit. The three rows stay in `docs/known-limits.md` as descriptions of how it works, not as things to fix.

## Run on through phases 4, 5 and 6 (user, 2026-12-31)

After "keep all three", the user: **"phase 4 til 6 too"**.

Orchestrator's reading: the pipeline does not stop for confirmation at the end of phase 3; it continues unit by unit through phase 4 (4.1–4.6), phase 5 (5.1, 5.2, 5.5, 5.6) and phase 6 (6.1–6.4) under the same standing instructions (one worker at a time; after two FAILs the orchestrator picks the fix and writes it up; a rule that can't be met waits for the user while the next independent unit runs; nothing goes to production unless the user says so). Phase 7 (audit, design pass) stays after launch, as the user set it. 3.8 SMS stays on hold until the user gives the monthly SMS volume.

Items that will need the user along the way, none of which stop the rest of the queue:
- 4.3: the "lead source and attribution" rule is to be added to `docs/done/reporting.md` when 4.3 is briefed. The user's words are "add 1 and 2 3 4" on the gap-check options; the orchestrator will write the rule from the option text the user chose, flag it as orchestrator's wording, and show it.
- 5.2 and 5.6: each rep connects their own Google mail / Google Calendar; the Gmail and Calendar scopes must be on the Google consent screen (the user's task in Google Cloud), and Hunza reconnects hunza.k@. The code can be built and tested against fakes before that.
- Any BLOCKED unit the orchestrator resolves itself is written up here and in the unit's commit message.

## In-app Help page for admins and reps (user, 2026-12-31)

The user: **"i want a guide built for the admins and the sales rep what is the best way to do it?"** Offered an in-app Help page rendered from markdown in the repo (recommended), an editable document, or both; the user: **"in app help page yes"**.

Orchestrator's reading: a new unit 3.12 after 3.11 (end of phase 3, when the rep workflow is complete), with its own rules file `docs/done/help.md` to be written in the user's words once they answer the draft rules shown to them. Not briefed until then.

## Phase 5 before phase 4 (user, 2026-12-31)

Shown the Sales inbox placeholder ("Not built yet") and told it is unit 5.1, still queued after phase 3 and phase 4, the user: **"build 5 before 4"**.

Orchestrator's reading: after phase 3 (3.2b, running → 3.3 → 3.4 → 3.5 → 3.6 → 3.9 → 3.10 → 3.11 → 3.12 Help) the queue is 5.1 Emails due and Sales inbox → 5.2 Email from the lead record (rep's own Gmail) → 5.5 Cadences → 5.6 Meetings, and only then 4.1–4.6 Reporting, then 6.1–6.4. 3.8 SMS stays on hold. The placeholder's "phase 4 … (Messaging)" wording is fixed by 5.1 when it replaces the page. 5.2 and 5.6 still need the Gmail and Calendar scopes on the Google consent screen and Hunza's reconnect of hunza.k@ before they work live; both can be built and tested against fakes first.

## Phase 5 straight after 3.2b; essential phase 3 next (user, 2026-12-31)

The user: **"i need 5 done asap best course of action?"** and **"what is essential for 3?"** Shown that nothing in phase 5 depends on 3.3–3.12, the proposed order 3.2b → 5.1 → 5.2 → 5.6 → 5.5 → 3.3 → 3.12 Help → 3.9 → 3.10 → 3.4 → 3.5 → 3.6 → 3.11 → 4.1–4.6 → 6.1–6.4, and the orchestrator's judgement that 3.3 (assignment) and 3.12 (Help) are the essential remaining phase 3 units, the user: **"do it"**.

Orchestrator's reading: that order is the queue. 5.5 is built now as stop-on-reply for email replies (rule 2 of `docs/done/cadences.md`); its "Send text" steps (rule 1) wait for 3.8, which stays on hold, so 5.5 will report rule 1 as not yet met rather than the rules file changing. 5.2 and 5.6 are built and tested against fakes; live use needs the Gmail send and Calendar scopes on the Google consent screen (user's step) and each rep connecting from Settings. The "essential" ranking of phase 3 is the orchestrator's judgement, not a user rule.

## 5.2 becomes "AI writes any email"; emails signed as ProperlyPR (user, 2026-12-31)

Shown the phase 5 units, the user: **"remove rep name theyre all from properly pr and for 5.2 wasnt AI supposed to write the emails i dont think we need templates"**. Asked how emails should be signed, chose **"ProperlyPR + shared phone"**; asked what 5.2 should become, chose **"AI writes any email from the record"**; and added **"all the emails are sent from hunza.k"**.

Orchestrator's reading: `docs/done/inbox-templates.md` 5.2 rules 5–8 are rewritten (Draft with AI in the compose panel; no templates screen or snippets; built-in templates stay only as the fallback; sender stays the shared hunza.k@ connection), and `docs/done/follow-up.md` gains rule 9b (signed "ProperlyPR" + the shared phone set on Settings; `{rep_name}`/`{rep_phone}` removed; the AI prompt stops receiving the rep's name and phone). Both changes are built by unit 5.2. The shared phone number itself is still to come from the user; until set, the sign-off is the company name alone. The roadmap's old 5.2 wording "sent from the rep's own Google Workspace mailbox" (2026-12-19) was stale and is replaced; no per-rep Gmail scope is needed.

## 5.2: the follow-up template editor stays (2026-12-31)

Open question 125: `docs/done/inbox-templates.md` rule 6 ("There is no admin templates editor and no personal snippets") conflicts with `docs/done/follow-up.md` 9a (templates "stay editable by admins"). The user: **"keep the editor"**. The existing Settings → Follow-up email templates editor (3.7a) remains; 5.2 built no new templates screen and no snippets. *Orchestrator's reading:* rule 6 is read as "5.2 adds no templates screen and no snippets"; the done-rules file itself is unchanged until the user says to change it.

## Google Sheets joins phase 6 (2026-12-31)

Asked which other Google APIs a future update should add, the user: **"use google sheets for sure"**. Asked what Sheets should do, the user picked all four offered uses — exports go to a Sheet, import leads from a Sheet, a live reporting Sheet, sync with an existing Sheet — and for timing **"With phase 6"**; then: **"along with download csv"**. *Orchestrator's reading:* exports write to a Sheet in addition to the CSV download, never instead of it. Recorded as roadmap unit 6.5. Not decided yet: which existing Sheet the two-way sync covers, and the done rules (to be asked for before 6.5 starts). Google side when it comes up: enable the Google Sheets API and add the `drive.file` scope (lets the CRM create and edit only the Sheets it made).

## Sidebar: "Emails due" link removed (2026-12-31)

The user, looking at the Sales inbox: **"take out emails due on the side bar if you can access it in sales inbox"**. It can (the Emails due tab, `/sales-inbox?tab=due`; `/emails-due` already redirects there). *Orchestrator's reading:* remove the Emails due entry from the sidebar; keep the `/emails-due` redirect so saved links still work; nothing else changes. Built as a small unit (5.1b) right after 5.6, since no two workers run at once. Also answers open question 121.

## Gap check answers (2026-12-31, evening)

The user, on the orchestrator's gap list: **"sales dialer is after nurture, have the templates for now and we can do ai draft after phase 3 is complete and backfil after phase 3, guide should be a priority before shipping"**. *Orchestrator's reading:*
- The Sales Dialer page is built (option a: a page over the CRM's own campaign records) as unit 2.18, right after 3.7d Nurture; rules drafted in `docs/done/sales-dialer-page.md` for the user to correct.
- The five meeting emails keep their templates; an AI prefilled draft for them is unit 3.13, after phase 3 is complete (open question 95 answered this way).
- The Help page (3.12) stays at the end of phase 3 and includes the back-fill of guide pages for everything built before it; it is a priority before shipping, i.e. phase 4 does not start, and no launch release is cut, until 3.12 is done.
- Not decided: a "small fixes" sweep of the known-limits "later" rows, and the Settings "send a test email" button; both stay unqueued until the user says.

## Workers stay on Opus (2026-12-31)

Asked "can i have sonnet agents building in the cloud?", the orchestrator laid out Sonnet for small units and a cloud trial on 5.1b. The user: **"okay stay on opus"**. Every feature-worker keeps running on Opus 5.5 with no model override. Building in the cloud was not taken up; workers stay local and one at a time unless the user says otherwise.

## Cloud worker set up as an on-demand cloud scheduled task (2026-12-31)

The user: **"set up a cloud session for this repo"**, then chose "Build the unit in docs/cloud-brief.md" and "None" for connectors. The orchestrator created the claude.ai cloud scheduled task **"ProperlyPR CRM cloud worker (on demand)"** (`trig_01TiY3e9zNNncKpq5dj1dt64`, https://claude.ai/code/routines/trig_01TiY3e9zNNncKpq5dj1dt64): disabled (its cron never matters), fired by the orchestrator on demand; model claude-opus-5-5 ("okay stay on opus"); no connectors; repo checked out fresh each run. Each run reads `docs/cloud-brief.md` on `staging`, builds that one unit under the committed feature-worker and review-gate definitions, runs all checks including Playwright in its sandbox, pushes `unit/<id>` and opens a PR to `staging`; the orchestrator verifies and merges. It never pushes `staging` or `master`. An earlier attempt at the Agent tool's remote isolation fell back to a local worktree, so that route is not used.

## A status change without a note starts the follow-up track (2026-12-31)

The user picked Nurture in the status dropdown on a lead and saw no follow-up start: **"when i click nurture it doesnt automatically begin the follow up system"**. That was done rule 1 of `docs/done/follow-up.md` working as written (a track starts from a status change *with a note* or a JustCall disposition). Asked whether a dropdown change with no note should start the track, and for which statuses, the user chose **"Yes, for every outcome status"** and added **"no i want it to happen to every follow up status"**: No answer, Voicemail, Callback requested, Email requested, Nurture, Not interested, Meeting booked and Missed meeting all start their track from a plain status change. Recorded as rule 1a of `docs/done/follow-up.md`; built as unit 3.7e, right after 3.7d. The orchestrator's reading, open to correction: a bulk status change on a list counts for each lead, and a stray dropdown pick replaces a running track exactly as a logged outcome does (rule 3). Then: **"from the dropdown, it if i click a status it should then ask me to change it with status automatically"**; asked what the dropdown should do, the user chose **"Open the note box, note optional"**: picking a status opens the "Change status with a note" box with that status chosen; Save changes the status and starts the follow-up, note or not; Cancel changes nothing. Rule 1b. The stray-pick worry above is covered by the box: nothing changes until Save.

## Fixes from the management demo (2027-01-01)

On 2026-12-31 the user demoed the CRM to Hunza Khan (management). The orchestrator read the transcript and listed the fixes; the user answered on 2027-01-01:

- **"every meeting goes to hunza it is on his calendar now, the reps have nothing to do with it."** → one company calendar, Hunza's, for every booking; reps connect nothing (unit 3.19, `docs/done/company-calendar.md`; answers open question 133).
- **"and 10 yes"** → CRM-derived lead states replace the imported work tab as a filter and column; a new lead has no due date (unit 3.20, `docs/done/lead-states.md`).
- **"have every email that is sent out with hunza khan and signed with his name"** → every email from "Hunza Khan <hunza.k@properlypr.com>" with his signature, editable on Settings; supersedes follow-up.md rule 9b's "ProperlyPR" sign-off (unit 3.23, `docs/done/sender-identity.md`).
- **"and yes to everything else, have these being worked on asap"** → Today in sections with an overdue count (3.14), US Eastern times and the typed-time bug (3.15), the slide-over does everything and no lost place (3.16), select all across pages (3.17), "Requested more info" removed (3.18), reschedule a step (3.21), typed DELETE (3.22), create a JustCall campaign from the CRM (3.24).
- Also asked: **"Walk every status as a salesperson do it now and find where things can be made easy for a sales person nothing should be hard to do the crm makes their life so easy"** → a read-only walkthrough agent is tracing every status path; its friction list becomes further units once the user has seen it.

Order after 3.7e: 3.15 → 3.23 → 3.14 → 3.16 → 3.17 → 3.18 → 3.19 → 3.20 → 3.21 → 3.22 → 3.24, ahead of the rest of phase 3. Hunza's demo words are quoted in each rules file as the source; the user's "yes" adopts them.

## Walkthrough extras adopted (2027-01-01)

The orchestrator's read-only salesperson walkthrough (`docs/reviews/salesperson-walkthrough-2027-01-01.md`) listed ten extra friction points with proposed fixes; the user answered **"yes"**. Recorded as units 3.25 (outcome prompt when a call ends), 3.26 (six small fixes), 3.27 (Interested and Gatekeeper get a default next-step task; the orchestrator chose next business day / Day 2 at the default slots) and 3.28 (a rep can clear their own Do not call within 10 minutes with a reason; Undo clears the flag). The calendar-connect return point was dropped as moot once 3.19 removes per-rep calendars. Order: after 3.22, before 3.24's merge.

## The second walkthrough's R rules win (2027-01-01)

The user supplied a second-walkthrough prompt (five runs, cases R01–R10, H0, S-A; saved verbatim as `docs/done/second-walkthrough-runs.md`) and, asked ten questions where it differed from the units queued that morning, answered **"pick the new R numbered rules over the old ones"**. So: outcome buttons replace the dropdown-opens-the-box control (R08 over follow-up.md 1b; 3.7e's server half stays); side panel only, no Full record link on rows (R10); Today in R09's order with Mine by default; Eastern only, no per-user zone; Hunza hosts every meeting, the rep is credited (R04); a reset to New keeps an open request (R01); Due today includes late work (R02); published addresses only after the rep confirms (R05); no rep self-clear of a stop (R06; unit 3.28 withdrawn); inconsistent records go to review (R03). Each affected rules file carries a "Governed by the second walkthrough" note. New units 3.29 (Run 0 harness) and 3.30 (R06). Order: 3.7e lands → Run 0 → Run 4 → Run 2 → Run 1 → Run 3, with the small independent units in the cloud alongside.

## Run 0 not run (2027-01-01)

The user: **"dont start run 0 since we have our own system"**. The second walkthrough's runs use the repository's existing test harness (PGlite, fakes, fixtures route, Playwright) rather than building the frozen-clock harness Run 0 describes; a check that cannot be run as written is reported as blocked. Order becomes: 3.7e lands → Run 4 → Run 2 → Run 1 → Run 3.

## Tests waived for the demo-fix batch (2027-01-01)

The user, asked whether to build without tests to reach a 6 pm deadline, decided: **"no tests at all"**. *Orchestrator's application, open to correction:* from Run 4 on, workers write no new tests, update none and run none; the gate before review is lint, typecheck and build; each R check is reported as "built, not tested" with what the worker saw running the app by hand; the review gate still runs on the diff; existing tests a change breaks are left in place and listed as "tests now out of date" for a later repair unit; the orchestrator's own verification is lint, typecheck and build. Rule 4 of `docs/done/all-features.md` ("has tests") is suspended for this batch, not deleted; 3.7e, 3.23 and 3.24 were built with tests before this decision. The full suite is expected to go red as behaviour changes; restoring it is a unit to queue after the batch.

## Hunza keeps both emails (2027-01-01)

Asked which of the two Hunza Khan accounts (hunza@properlypr.com, hunza.k@properlypr.com) should stay, the user: **"give hunza both emails, so one user two emails"**. One CRM user can have several sign-in emails; the two rows are merged. Unit 3.31, rules `docs/done/user-emails.md`; the JustCall-email and shared-sender matching reading in that file is the orchestrator's, flagged for correction.

## 3.25: a later JustCall disposition does not log a second outcome (orchestrator's judgement, 2027-01-01, for the user to confirm)

At the 3.25 merge the second review failed on rule 2 of `docs/done/call-outcome-prompt.md` ("if the rep answers first, a later disposition for the same call does not log a second outcome"): the build absorbed only a disposition mapping to the *same* status; a different one was applied as a second outcome and restarted the follow-up. The user was asleep and had said for this batch "dont pause the pipeline after 2 fails for now work with your best judgement to fix it til i am back and tell me what went wrong".

Orchestrator's decision: the sentence is read literally. When a person has already logged an outcome for that call (a manual `logsOutcome` status row written after the call started and before any later outgoing call to the lead), the webhook stores the disposition on the call and writes a JustCall timeline note naming the disposition and who logged the outcome, and changes nothing else. A disposition that arrives before the rep answers still closes the prompt and applies as before; calls with no person-logged outcome are unchanged (justcall-sync rule 1 still holds for them). The parenthetical "(the engine's 'already counted' rule)" in rule 2 was the rules author's guess at the mechanism, not a narrowing. Open question 256 asks the user to confirm or choose otherwise (record on the call only — this — or apply the status without restarting the follow-up).

## Run 3 (3.19b): a cancelled meeting at the agreed time is not a pending slot (orchestrator's judgement, 2027-01-01, for the user to confirm)

Cloud worker A built Run 3 (R04, R05, company-calendar rule 2, sales-small-fixes rule 2) and failed the review gate twice (PR #16). Review 1: the bell lacked "Add email", and meetings booked before the change would have been recorded as missed invitations — both fixed by the worker. Review 2: a meeting cancelled at the agreed time with the status left on Meeting booked showed as "Pending: invite not sent" with a "Prepare invite" that would re-invite a lead who had cancelled. The user had said for this batch "dont pause the pipeline after 2 fails for now work with your best judgement to fix it til i am back and tell me what went wrong".

Orchestrator's decision (the reviewer's recommended option 1): a meeting row at the agreed time, scheduled or cancelled, means the slot is not pending; Send invite refuses when the meeting at that time was cancelled ("This meeting was cancelled. Log what happened, or book a new time."); the missed-invitations job and Emails due treat it the same way. Also: Email requested without an address is refused server-side as well as in the browser (open question 344), and "Prepare invite" in Today → Your tasks is made to work or hidden. A local worker applies this on `unit/run3` with a fresh review; the failed-review count restarted. Open questions 340–346 (cloud) and 347+ (local) ask the user to confirm.

## Won status added as unit 4.1b (orchestrator's judgement, 2027-01-01, for the user to confirm)

Units 4.1 (PR #21, open question 411), 4.3a (PR #20, 434) and 4.5a (PR #22, 421) all found that the CRM has no **Won** status, while `docs/done/reporting.md` names Won in rules 2 ("Won 100"), 3 ("A lead moved to Won keeps its value as the amount won"), 10 ("Won so far in the month"), 11 ("deals won per month") and 13. Reading those rules as presupposing the status, the orchestrator briefed a small unit **4.1b** (cloud lane A, stacked on 4.1) that adds status `won`: label "Won", its own colour, a board column after Meeting booked, fixed at 100% in Probability by status, it ends the active follow-up track and needs no next step (a new derived state **Won** beside Closed for now — `docs/done/lead-states.md` rule 2 lists the states, so this is filed as open question 480), no JustCall disposition maps to it, and it is not a contact stop. 4.3a's Won column, 4.5a's deals-won and revenue metrics and 4.4's "Won so far" read the status once both are on staging. The user may reject the status or change its behaviour; nothing in the done rules was edited.

## Phase 6 units started while phase 3/4 wait for the user (orchestrator's judgement, 2027-01-01, for the user to confirm)

By 13:00 PKT on 2027-01-01 every unit with done rules that could be built without a user decision was built or merging: 3.8 is on hold, 3.10/3.11/4.3b/4.6/6.5 have no rules yet, 3.13 and the Help back-fill are "after phase 3" in the user's words, and 4.2 needs 4.1 and 4.5a on staging first. Rather than leave the cloud lanes idle, the orchestrator started the three phase-6 units whose rules exist (`docs/done/platform.md`): 6.4 full export (lane A), 6.2 public read API and webhooks (lane B), 6.3 audit log (lane C), each told to merge `origin/staging` before pushing so that 6.3 covers every write path and 6.4 every table that landed during its run. 6.1 workflow rules waits for 3.4b's tags to land; 4.2 goes to lane D when 4.1/4.1b and 4.5a/4.5b are on staging.

- 2027-01-01 3.37b: the note beside an AI draft must not name the AI model (user: "i dont want this: The note beside an AI draft now reads 'Drafted by Claude Opus 5.5 from …'"). Rule 3 of docs/done/ai-models.md amended; the admin Scheduled jobs descriptions keep the model name.

- 2027-01-01 3.37 (OQ 924): a model-id override with a typo is not validated and does not fall back; left as built (user: "1"). Revisit if the models are ever switched from Railway.

- 2027-01-01 3.35b: the admin digest on the bell (notifications.md rule 9b) stays; the first-run tour tells admins what it is (user, on seeing Hunza's digest line as Waleed: "keep it but notify in the tours guide"). Rule 10 of docs/done/first-run-tours.md.

- 2027-01-01 release 6 held for a fix (user: "1"): the release-6 test pass found Restore from Trash failing for every lead with a contact (3.10; in production since release 5). Fixed as 3.10b before release 6. Its seven correct test edits were merged (51c459a); the suites as a whole stay out of date (about 195 unit and 100+ e2e failures from units before today: Eastern time, Won, retired Requested-more-info, 3.19a calendar, 3.23 signatures, 3.33 dialer). Test repair per rule family is still to be scheduled; cloud lane E (test runner) reports on staging without fixing.

- 2027-01-01 3.35c: the lead panel (slide-over) gets its own first-run tour (user: "there should be a tour for when you click on an org and the sidebar opens up"). Rule 11 of docs/done/first-run-tours.md; 3.35 had skipped the panel on purpose.

- 2027-01-01 3.35d/3.35e: every remaining screen and window gets a tour (user: "all of them and have a cloud worker build it"): Import, New organization, Emails due, the email composer, the dialer dock, Merge duplicates, a Ctrl K / Menu step on Today; drill-down pages show the parent's tour. Rule 12 of docs/done/first-run-tours.md. Cloud lanes D (pages) and A (overlays, after 3.35c).

- 2027-01-01 Phase 8 (user pasted the full assignment "ProperlyPR CRM remaining fixes and workflow tests"): saved verbatim as docs/done/rep-workflow-fixes.md; built as units 8.1-8.7 in the brief's order. Tests are on for these units (the brief asks for them); the "no tests at all" waiver stays only for the tour units. Deployment and provider traffic stay outside these units, as the brief says.


## Emails due tour folded into 3.35e (orchestrator's judgement, 2027-01-01, for the user to confirm)

Open question 970 (3.35d, lane D): `/emails-due` only redirects to `/sales-inbox?tab=due`, and the tour host picks a tour from the path alone, so an Emails due tour needs a small edit to `tour-host.tsx` (read the `tab` query and map `/sales-inbox?tab=due` to `emails-due`). The 3.35d brief forbade touching `tour-host.tsx` only to avoid a merge clash with 3.35c, not because of a user rule, so rule 12 stands as written and the Emails due tour is built in 3.35e (the overlay tours: email composer, dialer dock, Merge duplicates), which edits the host anyway and starts after 3.35c lands. The worker's option 2 (make `/emails-due` a real page) was not taken because it changes how the screen's URL behaves. Questions 971 (drill-downs show the parent's tour with some ring-less steps) and 972 (Import steps without a ring before a file is chosen) stay open for the user.
