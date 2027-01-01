# Open questions: decision list

For the product owner. Every numbered item in docs/open-questions-phase3.md is sorted here into one of four sections, so the open ones can be decided in about an hour. These are recommendations only: nothing below has been decided, and nothing in the CRM changes until you answer.

Read from staging at commit **24d47d1** (which contains f3fdb2e).

| Section | Items |
| --- | --- |
| Decide now | 85 |
| Confirm as built | 379 |
| Already answered | 75 |
| Duplicates | 37 |
| **Total** | **576** |

How to read it:

- **Decide now**: questions that change what a rep or admin sees or what leaves the CRM (data sent to Google, Anthropic, JustCall or through the API), or where the recommendation is to change how the CRM works. An item already listed in docs/known-limits.md goes under Confirm as built instead, whatever it asks. Biggest effect first in each group.
- **Confirm as built**: a default is already working, or the item is already listed in docs/known-limits.md; also corrections to help text or developer notes that need no decision. Saying yes to a line accepts its recommendation: most lines keep what was built, but some recommend a change, so read the recommendation before saying yes. The most important changes recommended there are 895 (a number marked do not call while it waits for the dialer can still be dialled), 262 (removing a sign-in email doesn't end that session), 270 (any company account can be connected as the company calendar), 275 (disconnecting the mailbox can stop meeting booking), 139 (the lead can see the CRM link in the invite) and 685 (webhooks may use unencrypted addresses). The live checks to run on production come last in each group.
- **Already answered**: closed by a decision in docs/decisions.md or by a later unit, with the source named; also notes that asked for no decision at all.
- **Duplicates**: asks the same thing as another number; answer the main number and the duplicate follows.
- The question file used a few numbers twice (350, 351, 352, 353, 880, 891 and 893). Each is listed twice here, with a word in brackets saying which one it is.
- docs/known-limits.md sometimes cites a question number that belongs to another question: its "open question 892" is the dialer question 895 here, and its "open question 339" and "340" are not the source file's 339 and 340. Placements here follow what each question says, not those numbers.
- "The build lead" is the agent that coordinates the building work (the orchestrator in the project files). Its readings are recommendations like everything else here and wait for your answer.
- "Live check" lines are tests to run by hand. The staging site was removed on 2026-12-23 (docs/decisions.md, "Hosting"), so they point at localhost or production.

## Decide now (85)

### Calls and coaching (6)

Covers JustCall calls and the dialer, logging call outcomes, incoming calls, call scripts, AI call scoring, Sales Dialer campaigns.

- **33.** Sales Dialer receives the phone number, "Person (Organization)" as the name, and the working email unless Email allowed is No — Recommended: keep, because JustCall has no company field and needs nothing more to dial.
- **892.** Calls to do-not-call leads are still scored, so their transcripts go to Anthropic (nobody is contacted) — Recommended: keep do-not-call leads' transcripts out of Anthropic, because those people asked for no contact.
- **362.** A JustCall disposition still applies after the rep logged an outcome on the incoming-caller card — Recommended: use the same rule as outgoing calls (noted on the call, status unchanged), because one rule for both is easier to trust.
- **821.** Should there be a separate Gatekeeper outcome (today Not connected asks "Who decides?")? — Recommended: no, because fewer outcome buttons keep logging quick.
- **880.** (call scoring, unit 4.6) Call coaching is visible to the call's agent and admins only, not to the lead's assigned rep when another rep made the call — Recommended: let the lead's rep see it, because it is about their lead.
- **840.** On a paused follow-up, the dock shows the default first-call script instead of the step's script — Recommended: show the current step's script, because it fits the conversation.

### Contacts (16)

Covers lead and organization records, lists and bulk actions, do not call and contact stops, duplicates and merging, comments, files, several contacts.

- **167.** The side panel jumps to the next lead whenever the open lead leaves the list, even because of someone else's change, and a half-typed note is lost — Recommended: move on only after the rep's own outcome, because losing typed notes is frustrating.
- **232.** The list filters for work states still show leads with a contact stop (Today already leaves them out) — Recommended: leave stopped leads out of those filters, because a stopped contact shouldn't be in any work queue.
- **246.** Change status or Assign on a very large selection (say over 500 leads) asks for no confirmation — Recommended: ask for confirmation above 500 leads, because one slip would start follow-up on hundreds of leads.
- **301.** A rep who sees a lead only through a mention can mention someone else, opening the lead to them too — Recommended: only people who can normally see the lead may pass access on, because access shouldn't spread hand to hand.
- **393.** A bulk status change also moves do-not-call leads (the flag stays, nobody is contacted) — Recommended: skip do-not-call leads and report them as skipped, because they shouldn't move into outreach statuses.
- **166.** Previous/Next and "Lead N of M" in the side panel cover only the current page of 50 — Recommended: cover the whole filtered list, because reps working through a list shouldn't stop every 50 leads.
- **191.** Moving one lead to Trash takes two taps (a short confirm, then Undo), although the rule says it "stays one tap with Undo" — Recommended: keep the confirm and adjust the rule's wording, because Hunza asked that deleting not be easy.
- **236.** The "Do not call" button can stay visible for a moment after it was pressed — Recommended: also hide it whenever the status is Do not call, because a second press does nothing useful.
- **242.** Unticking one lead inside an across-pages selection drops back to that page's ticked rows — Recommended: keep the big selection minus that lead, because that is what people expect.
- **325.** The Do Not Call, Trash and Review lists don't show the state chip, though the rule says "every list" — Recommended: add it, because the rule asks for it.
- **350.** (files, unit 3.6) The file rules still say "R2" in two places, though a Railway bucket was chosen — Recommended: change "R2" to "the storage bucket" in the files rules (only you edit them), because the user chose Railway.
- **390.** "Select the first n" refuses a number over the limit instead of quietly taking the limit, though the rule says "capped at the export limit" — Recommended: take the limit and say so, because that is what the rule says.
- **501.** Typing straight after picking a mention can put the first letter at the end of the text (seen with automated typing) — Recommended: fix the cursor placement, because a real rep would hit it too.
- **571.** After a merge the kept lead can carry two next steps until the next outcome — Recommended: cancel the other lead's open default steps when the kept lead already has a next step, because two next steps confuse Today.
- **825.** Saving a contact email that already unsubscribed isn't refused, though "Add email" refuses it — Recommended: refuse it, because both ways in should agree.
- **851.** There is no way to add or remove tags on many leads at once — Recommended: not now, because tags are new and one by one is enough until use shows otherwise.

### Sources (8)

Covers where leads come from (CSV, Google Sheet, N8N, campaign import, calls) and who gets them (the rotation).

- **106.** A campaign contact that JustCall marks do-not-call is skipped by the import: no lead is made and nothing is marked in the CRM — Recommended: create it as a do-not-call lead, because the CRM then also blocks the number if it later arrives from a CSV or N8N.
- **866.** Leads imported from a Google Sheet are recorded as source "CSV", with the Sheet and tab as detail — Recommended: give Google Sheet its own source, because reports by source should tell them apart.
- **871.** "Create lead from this call" and Review's "Add organization from this call" are recorded as hand-added "from call" — Recommended: give calls their own source, because incoming calls are a real channel worth measuring.
- **877.** Should the API return a lead's source, and should workflow rules be able to use it as a condition? — Recommended: add it to the API now and to workflow rules later, because the API change is small and tools will want it.
- **450.** "Assign unassigned leads" also gives out leads whose CSV named a rep the CRM doesn't know (open "rep not matched" Review item) — Recommended: leave those until the Review item is resolved, because the file meant a specific person.
- **451.** The CSV "Assigned rep" match uses a rep's name or main email only, not their extra sign-in emails — Recommended: match any of their emails, because sign-in, JustCall and the campaign import already do.
- **876.** Admins can pick any source when correcting one, API and Unknown included — Recommended: leave those two out of the choices, because nothing real sets API and Unknown hides the true source.
- **878.** Should the Overview show the pipeline by source, or carry a source filter into its links? — Recommended: not now, because Sales Analytics already shows conversion by source.

### Sheets and exports (7)

Covers Download CSV, the full export, Google Sheets.

- **761.** The full export's webhooks list contains whole webhook addresses, including any password-like code inside them — Recommended: hide those parts, as the audit log already does, because such codes are secrets.
- **860.** A full export to a Google Sheet includes do-not-call leads' contact details, as the zip does — Recommended: keep, because a backup must be complete and it sits in the admin's own Drive.
- **668.** The full export's times are in world time (UTC) although the Eastern-times rule lists exports — Recommended: add Eastern columns beside the world-time ones, because the rule asks for Eastern and world time keeps the backup exact.
- **893.** (call scoring, unit 4.6) The Calls CSV's "number is a do-not-call lead" check looks only at each lead's main phone, not its other contacts — Recommended: check every contact's phone, because do not call covers every contact.
- **667.** Downloads have no marker telling Excel the text format, so accents can show wrongly when opened by double-click — Recommended: add the marker, because most people open these in Excel on Windows.
- **670.** If one chunk of the full export takes over 2 minutes, the export is marked failed while still running — Recommended: allow it longer, because a slow chunk shouldn't look like a failure.
- **837.** The Calls list CSV has no column for the questions asked — Recommended: add it, because admins will want it in downloads.

### Follow-up and drafts (21)

Covers follow-up tracks and steps, tasks, Today, the bell, emails and the Sales inbox, AI email drafts, meetings, Nurture, the signature.

- **81.** What goes to Anthropic for the first follow-up email: the call transcript (only its start and end for calls over 60,000 characters), the call's date, the organization's name, the contact's first name and the signature (Hunza Khan, ProperlyPR, the company phone), never the lead's email address, phone or notes — Recommended: keep, because it is the least the AI needs to write the email.
- **130.** Draft with AI is sent the lead's 10 newest status changes and who logged them, never the notes typed with them — Recommended: keep, because notes can hold anything a rep wrote about the person.
- **171.** What are Hunza's title and ProperlyPR's website for the email signature? — Recommended: send both (or type them on Settings, Email signature), because every email to a client shows the signature.
- **22.** Reps are told about every Review item on their leads, including kinds only admins can see on Review and items the rep caused themselves — Recommended: leave out admin-only kinds and the rep's own doing, because those point at things the rep can't open and add noise.
- **49.** Not interested moves a lead to Nurture with a check-in every 90 days, and JustCall's "Disqualified" maps to Not interested, so disqualified leads are checked in on for good — Recommended: map "Disqualified" to Closed for now (no check-ins), because a disqualified lead isn't worth calling back.
- **158.** Undo after logging No answer on a Meeting booked lead stops the meeting follow-up — Recommended: make Undo leave the meeting follow-up running, because undoing a slip shouldn't cancel a booked meeting's steps.
- **231.** When a lead is marked do not email, an open Send info step stays open, and completing it by hand counts as the email being sent — Recommended: cancel open email-only steps when a lead is marked do not email, because the email can't be sent.
- **321.** The "past its due date" notification still uses the imported Due date, while every screen now uses the lead's next step — Recommended: switch it to the next step's due time, because the bell should agree with the screens.
- **322.** A do-not-email lead whose current step is an email drops off Today even when a later call is pending — Recommended: show the pending call, because do not email doesn't block calls.
- **340.** Stopped leads (do not email or paused) show on Emails due as blocked rows with no action, as one rule of the second walkthrough asks, while another says stopped contacts stay out of every work queue — Recommended: keep the blocked rows, because the rep then sees why the email isn't going out.
- **466.** A reply pauses follow-up steps but not the default next step set after Interested or Not connected — Recommended: hold the default next step too, because the rule says a reply holds the open steps.
- **814.** "Draft with AI" on a meeting step gets only the step's name, not the meeting's time and link — Recommended: send the meeting's time and link too, because the draft can't mention the meeting otherwise.
- **23.** A CSV import that gives a rep 500 leads writes 500 "Lead assigned to you" notifications — Recommended: one summary notification per import, because 500 rows bury everything else in the bell.
- **40.** Out-of-office replies and bounce notices in a thread the CRM started go on the timeline and ring the rep's bell — Recommended: keep them on the timeline but don't ring the bell, because an automatic notice needs no action.
- **127.** Reps can still save their own phone under Settings, Your details, but nothing uses it any more — Recommended: hide the card until something uses it, because a setting that does nothing confuses reps.
- **235.** A paused lead's open step still shows as overdue in red with Reschedule — Recommended: show it as held, like a do-not-call lead's, because red suggests work the rep can't do.
- **351.** (meetings, Run 3) The "has started" message shows while a booked meeting is in progress — Recommended: reword it to "in progress", because "has started" reads like a warning.
- **352.** (meetings, Run 3) Two browser sessions pressing Send invite at the same moment can both send an invite — Recommended: prevent the second one, because two invites look careless to a client.
- **441.** After "No answer" on a call step in "Later and other tasks", a second press more than 2.5 seconds later logs another No answer — Recommended: lock the row until the list refreshes, because a double press shouldn't log two tries.
- **443.** Today's inline "They answered" buttons don't pre-fill the published email for Email requested, as the record does — Recommended: pre-fill it for the rep to confirm, because it saves typing and the rep still checks it.
- **853.** The "Meeting booked: the email with the invite" template is still editable on Settings but never used since Run 3 — Recommended: hide it from the editor, because editing it changes nothing.

### Overview and analytics (9)

Covers Overview, Sales Analytics, Forecast, deal values and Won, goals, contests, celebrations.

- **610.** "Won" means two things: Sales Analytics counts every move to Won in the period; goals, contests, the scorecard and Forecast count only leads still Won — Recommended: keep both and label Sales Analytics' column "Moved to Won", because one measures activity and the other results.
- **349.** Who gets credit for a meeting: the person the booking is credited to, or the person who set the agreed time, when they differ — Recommended: the booking credit, because the second walkthrough said the rep is credited while Hunza hosts.
- **410.** No status matches the reporting rules' "Contacted" or "Proposal sent" for win chances — Recommended: give Callback requested and Email requested 10% and leave 60% unused, because they are the closest to "Contacted" and admins can change any percentage on Settings.
- **481.** A Won lead with the do-not-call flag counts 100% in one place but 0 in the forecast rule from 4.1 — Recommended: count it 100%, because the deal was won whatever happens to calls.
- **728.** The Overview shows two different "Meetings booked" numbers (each lead once, by the mover; and every move, by the person) — Recommended: use one definition, each lead once credited to the mover, because two numbers with one name confuse.
- **474.** The Rep filter chip says "Someone" for pending or disabled accounts linked from Forecast — Recommended: show their names to admins, because admins know who they are.
- **492.** May an admin move a not-yet-started contest's start to today or earlier? — Recommended: today yes, earlier no, because counting work from before people knew about the contest is unfair.
- **721.** Overview's "Leads without a next step" leaves out Won leads, but Sales Analytics still counts them — Recommended: leave Won out in Sales Analytics too, because the two numbers should match.
- **722.** On a rep's page, some team averages divide by reps and admins with numbers, others by active reps only — Recommended: divide by active reps everywhere, because admins aren't measured.

### Audit and API (12)

Covers the audit log, the API and webhooks, workflow rules, sign-in accounts, the shared mailbox and calendar connections.

- **28.** Only hunza.k can connect or disconnect the shared mailbox, so if that account is unavailable nobody can stop sending — Recommended: let any admin disconnect in an emergency (connecting still needs Hunza's Google account), because stopping outgoing mail shouldn't wait for one person.
- **134.** Is the Google consent screen set to "Internal" (company accounts only) or "External"? — Recommended: Internal, because then only properlypr.com accounts can use it and Google shows no unverified-app warning.
- **688.** The lead data sent by the API and webhooks leaves out deal value and expected close date — Recommended: include them, because tools like N8N will want them for reporting.
- **689.** "Reply received" events are also sent for automatic answers such as out-of-office — Recommended: send them with a flag saying they were automatic, because each receiving tool can then choose.
- **826.** The API and webhooks carry only the main contact's details — Recommended: add the list of contacts, because tools like N8N will need every contact.
- **683.** "Call logged" fires when JustCall first reports a call; a rep's logged outcome is a status change, not a second "call logged" — Recommended: keep, because it keeps one event per call.
- **684.** No event is sent when a lead is unassigned — Recommended: send "rep assigned" with no rep, because tools watching assignment should see it.
- **687.** For a rep, the API keys and Webhooks pages show "not found", while the N8N page says "Admins only" — Recommended: show "Admins only" on all three, because it explains itself.
- **706.** A person's own board pin changes are recorded in the audit log — Recommended: leave them out, because they are personal layout, not data.
- **740.** A workflow rule's "lead reopened" means back from Trash or out of Closed for now or Nurture, not out of Not interested — Recommended: count leaving Not interested too, because such a lead is coming back to life.
- **780.** A full export is recorded when started and when downloaded, not when finished — Recommended: record when it finishes too, because admins can then see it completed.
- **867.** The audit row for "sent to Google Sheet" doesn't include the Sheet's link — Recommended: include it, because admins can then open what was sent.

### Help and layout (6)

Covers Help pages, the board layout, screen widths, time display and wording.

- **894.** On a computer the open dock covers the row icons at the bottom of a long list — Recommended: leave room under the dock, because reps can't reach the last rows.
- **70.** The board's column order differs from the order used by the table's status sort, Move to and the phone's list — Recommended: use the board's order everywhere, because two orders make statuses harder to find.
- **144.** The Sales Dialer section's description still reads "Work through a list of leads and call them one after another." — Recommended: change it to "JustCall Sales Dialer campaigns and the leads the CRM put in them.", because the old text describes something that wasn't built.
- **213.** Some places (typing previews, booking slots, meeting timeline text) don't say "Same time for the lead" or "Lead's time unknown" as the others do — Recommended: add the same wording there, because one consistent phrase avoids confusion.
- **214.** The top bar's "Updated 3:05 PM" has no "ET" — Recommended: add "ET", because every other time carries it.
- **898.** At 1366 pixels with the side panel open, the call-script panel beside the dock covers part of the side panel and the list — Recommended: fix the layout, because it hides the lead the rep is calling.

## Confirm as built (379)

### Calls and coaching (51)

- **35.** Taking a lead out of a campaign leaves its JustCall contact in place and doesn't put do-not-call numbers on JustCall's own do-not-call list — Recommended: also add do-not-call numbers to JustCall's do-not-call list, because JustCall's own keypad can still dial a number the CRM blocks.
- **886.** Before a transcript goes to Anthropic, phone numbers, emails, the lead's contact names and the organization's name are removed — Recommended: keep, because coaching needs none of them.
- **895.** If a lead is marked do not call or paused while its number waits for the dock, it can still dial within 3 minutes unless the open tab hears about it (documented) — Recommended: ask the server again just before a delayed dial, because a do-not-call number must never be dialled.
- **181.** A campaign created from the CRM is assigned to agents by JustCall, so a rep's new campaign can drop out of their own picker — Recommended: assign it to the rep who created it when JustCall allows, because the rep expects to use what they just made.
- **256.** Once a rep has logged a call's outcome, a later different JustCall disposition is noted on the call but changes no status (the build lead's reading of rule 2) — Recommended: confirm, because the rep was on the call and knows best.
- **258.** A later JustCall do-not-call disposition still marks the lead do not call even after the rep logged an outcome — Recommended: keep, because do-not-call requests are legal protection.
- **360.** The incoming-caller card shows a rep who can't open the lead its organization, person, rep and status, with no link — Recommended: keep, because the rep is on the phone with them and sees nothing more.
- **822.** Export to JustCall and Sales Dialer campaigns send only the main contact's number — Recommended: keep, because JustCall has one contact per number.
- **882.** Only calls whose transcript arrived within 7 days are scored, so old calls weren't sent to Anthropic — Recommended: no back-fill, because it sends old conversations out for little gain.
- **34.** A number someone added to a campaign by hand in JustCall is then tracked by the CRM and taken out when the lead becomes do not call — Recommended: keep, because it keeps do-not-call protection working.
- **36.** When two leads share a number and only one goes to Trash, the number stays in the campaign for the other — Recommended: keep, because JustCall has one contact per number and the other lead is still being worked.
- **37.** A rep sees the Sales Dialer campaigns whose JustCall agents include their CRM sign-in email — Recommended: keep, because since unit 3.31 any of a person's sign-in emails matches.
- **142.** On the Sales Dialer page reps see only leads assigned to them, not unassigned ones — Recommended: keep, because otherwise every rep would see every campaign holding an unassigned lead.
- **145.** Leads in Trash stay listed on a campaign, marked "In Trash" and not openable — Recommended: keep, because the counts then add up.
- **159.** Do not call keeps a confirm step (two clicks); every other outcome is one click — Recommended: keep, because do not call is hard to undo.
- **160.** "Also add a task" was dropped from the outcome buttons but stays on the note form — Recommended: keep, because the buttons are for speed.
- **170.** Sales Dialer campaign rows have no Previous/Next — Recommended: keep, because the page has two tables and no single order.
- **182.** JustCall's plan may allow only 3 Sales Dialer campaigns per type; a refusal shows JustCall's own message — Recommended: keep, because the message explains the limit.
- **184.** Any approved user, not only admins, can create Sales Dialer campaigns — Recommended: keep, because it matches who may add leads to Sales Dialer.
- **240.** A rep can keep adding their selection to a campaign they created in the CRM even when JustCall hasn't assigned it to them — Recommended: keep, because otherwise a large selection would stop halfway.
- **251.** The "Call started" timeline line doesn't show "No outcome / Log outcome" — Recommended: add it, because a skipped call should be visible before JustCall reports it.
- **252.** The collapsed JustCall pill says "Call ended, 1:03", not that an outcome is waiting — Recommended: say "Log outcome: [organization]", because reps forget to log.
- **254.** The outcome prompt keeps "More" (the other statuses) after its eight buttons — Recommended: keep, because the status box works the same way.
- **255.** "Log outcome" appears only on a lead's newest outgoing call; older calls would need a bigger change — Recommended: not now, because the newest call covers almost every case.
- **257.** A late JustCall report from the previous call can show as the new call's outcome; matching by JustCall's own call number would fix it once confirmed — Recommended: switch to JustCall's call number once a real call confirms it, because time windows can pick the wrong call.
- **259.** A call attached from Review after someone already logged an outcome only has its disposition noted — Recommended: keep, because it follows the same "rep first" rule.
- **282.** Today's main rows keep the full "Call" button; the leads list shows the number only on wide screens — Recommended: keep, because it fits the space.
- **361.** No incoming-call banner on phones (JustCall can't report ringing there) — Recommended: not now, because it would need a new signal from JustCall.
- **363.** "Open record" from the caller card goes to the record page, not the side panel — Recommended: keep, because the side panel would cover the dialer and the hang-up button.
- **364.** The incoming-call card matches a rep's pick to JustCall's call by time, not by JustCall's own call number (not yet confirmed to match) — Recommended: switch to the call number once a real call confirms it, because a time window can pick the wrong call.
- **365.** "Last email" on the caller card leaves out Instantly campaign emails — Recommended: keep, because Instantly is on the back burner.
- **831.** Which script shows: the step's own script, else the default, else none (admins see "No script for this step") — Recommended: keep, because the most specific script wins.
- **832.** Scripts attach only to steps with a call; Nurture's rounds share the 30, 60 and 90-day scripts — Recommended: keep, because only calls need a script.
- **833.** An incoming call shows the default script once the caller card knows the lead — Recommended: keep, because the rep needs something to say.
- **834.** Calls the dock can't see (JustCall's own window, the phone app, Sales Dialer) have their questions ticked from the record and attached by time — Recommended: keep, because those calls are otherwise invisible to the CRM.
- **835.** Questions ticked from the record attach to a call within 2 hours, so two quick calls can mix up — Recommended: keep, because it is rare.
- **841.** Each save of ticked questions writes one audit row, so one call can make several — Recommended: keep, because each row is accurate.
- **881.** JustCall's own AI notes stay beside the CRM's coaching, so a call shows two summaries — Recommended: keep both for now, because reps already know JustCall's.
- **883.** A call is scored once: no re-scoring, no "score again", and a call that failed three times stays failed — Recommended: keep, because cost and noise stay low.
- **884.** The talk share relies on the AI saying which speaker is the rep — Recommended: keep, because a fixed rule would be wrong on incoming calls.
- **885.** The coaching line on the timeline appears only for calls started from the CRM; other calls show coaching in the Calls panel and list — Recommended: keep, because coaching is still visible for every call.
- **889.** The talk-listen ratio is worked out by the CRM from timings once the AI names the rep's speaker — Recommended: keep, because it is a fair reading of the rule.
- **893.** (dialer, unit 3.33) Changing page while the server is still answering a phone-button press drops that press — Recommended: keep, because the rep can press again.
- **896.** The dialer window is opened in a way some browsers may not reuse or size as asked (untested) — Recommended: check it in Chrome, Edge and Safari, because only real browsers can tell.
- **897.** If the rep never signs in to JustCall and the waiting number is dropped, the timeline still says "Call started" — Recommended: keep, because the press did happen.
- **38.** Live check: Sales Dialer add and automatic removal on do not call with a test campaign — Recommended: run it on production with a number you own, because JustCall's real behaviour is unconfirmed.
- **146.** Live check: open the Sales Dialer page as an admin and as a rep and compare each campaign's "in it now" with JustCall's own count — Recommended: run it on production, because differences from numbers changed by hand in JustCall are expected and worth knowing.
- **147.** Live check: the Sales Dialer page and one campaign load on the production database — Recommended: run it on production, because it was only tried on the test database.
- **180.** Live check: whether JustCall accepts "US" as the country when the CRM creates a campaign — Recommended: check it on the first real "New campaign", because JustCall's own example uses it but only the live account can confirm.
- **183.** Live check: whether JustCall lists a new, empty campaign as active (if not, duplicate campaigns are possible) — Recommended: check it on the first real "New campaign", because only the live service can tell.
- **891.** (call scoring, unit 4.6) Live check: not yet tried against the real Anthropic service (that the answer format is accepted and long calls fit) — Recommended: score one call on production, because only the live service can confirm it.

### Contacts (42)

- **169.** The "Open full record" link was removed from the side panel; the full record is reached by its direct link only — Recommended: keep, because the second walkthrough asked for the side panel only.
- **192.** "Queue removals for existing blocked leads" doesn't ask for typed DELETE — Recommended: keep, because it deletes no CRM data.
- **220.** A New lead whose only history is imported next-step text ("Cold call 3") counts as Never called — Recommended: keep, because imported text isn't a logged try.
- **221.** Many imported leads will show the Review state (no owner, old due date) — Recommended: expect it at first and use "Assign unassigned leads", because imported leads arrive without owners or with old dates.
- **223.** A warm lead with a contact stop stays on Interested with the state "Do not call" — Recommended: keep, because the second walkthrough's contact-stop rules govern it.
- **241.** Bulk actions run in batches that keep paging and links working during a run — Recommended: keep, because it is how the select-all rule was met.
- **243.** A selection across pages is fixed at the moment it is made; every action re-checks each lead — Recommended: keep, because a selection shouldn't grow by itself.
- **245.** Result panels list at most 100 skipped leads by name, under counts by reason — Recommended: keep, because the counts cover the rest.
- **247.** Leaving the list during a bulk run lets it carry on with no Stop, and a second run can start alongside — Recommended: block a second run while one is going and offer Stop, because two runs at once can clash.
- **248.** The selection is cleared when a run ends — Recommended: keep, because a finished action shouldn't leave leads ticked.
- **302.** A mention notification opens the full record at the comment, not the side panel — Recommended: keep, because the reader needs to see the comment in place.
- **303.** Admins can be mentioned and get mention notifications — Recommended: keep, because reps often need an admin.
- **304.** A task owner who can see the lead only through a mention can still complete its follow-up step — Recommended: refuse it, because working a step needs real access to the lead.
- **310.** The duplicate check reuses the existing "possible duplicate" Review kind; older items show as before — Recommended: keep, because one kind for one thing is simpler.
- **311.** Same EIN stays a duplicate signal and now also applies on edits and N8N fills — Recommended: keep, because a matching EIN is a strong sign.
- **312.** After "Not a duplicate", a new signal raises the pair again, marking the new one "(new)" — Recommended: keep, because new evidence deserves a second look.
- **313.** Shared hosts (Facebook, Linktree, Google Sites, Wix and similar) never count as "same website" — Recommended: keep, and add others if reps report false matches, because many small organizations use them.
- **314.** A pair item sits on the organization whose save raised it, so the other organization's rep doesn't see it — Recommended: keep, because reps don't see other reps' organizations.
- **315.** A pair item is closed only by "Not a duplicate" or a merge — Recommended: keep, because a possible duplicate shouldn't be waved away.
- **316.** A later city match isn't a new signal after "Same name and state" was dismissed — Recommended: keep, because a city match adds nothing new.
- **317.** Names keep only plain letters and digits, so "Café" and "Cafe" don't match — Recommended: treat accented letters as plain ones, because they are the same organization.
- **318.** The working email typed with Email requested or Meeting booked also runs the duplicate check — Recommended: keep, because a new address can reveal a duplicate.
- **319.** Saving and importing now hold records more lightly, to prevent the database getting stuck — Recommended: keep, because it is the developers' fix against freezes.
- **323.** The shared "next step" rule behind the lists was only timed on test data (about a tenth of a second per list at 6,000 leads) — Recommended: measure it on a copy of production data before release, because real numbers may be slower.
- **324.** A do-not-call lead's board card shows the Do not call mark instead of the state chip — Recommended: keep, because do not call matters most.
- **326.** Old links to the removed work-tab filter now show the unfiltered list without a word — Recommended: keep, because the old filter no longer exists.
- **351.** (files, unit 3.6) Files are never purged, because there is no permanent delete from Trash — Recommended: keep, because soft delete only was decided.
- **352.** (files, unit 3.6) The way the CRM addresses the file storage is fixed; a setting could be added if Railway's bucket needs the other way — Recommended: add the setting only if the live check fails, because it may not be needed.
- **353.** (files, unit 3.6) Text and CSV attachments are accepted only in the standard text format, so Excel's default Windows CSV with accents is refused — Recommended: accept Excel's Windows format too, because reps will attach files saved from Excel.
- **370.** A merge moves the other lead's files, comments and incoming-call picks to the kept lead — Recommended: confirm, and have every later unit add its own records to the merge, because nothing should be left behind.
- **371.** When the kept lead has no rep and the other has one, the merge gives it that rep and notifies them — Recommended: keep, because a missing rep counts as a blank field.
- **372.** With several leads per organization, only the kept lead's first lead receives the other's records — Recommended: keep, because today every organization has one lead.
- **391.** Coming back to the same filter through a saved view or Back brings the across-pages selection back — Recommended: keep, because every action re-checks each lead anyway.
- **392.** Bulk batches are sent from the open tab, so closing the tab stops after the batch in flight — Recommended: keep, because a job that runs on without the tab is a much bigger build.
- **540.** A rep who sees a lead only through a mention can see and download its files, read-only — Recommended: keep, because the files rule says "anyone who can see the lead".
- **541.** Someone who added a file while the lead was theirs can't remove it once they see the lead only through a mention — Recommended: keep, because removing needs real access to the lead.
- **561.** Merging two user accounts drops the older of two incoming-call picks for the same number instead of failing — Recommended: keep, because the newer pick is the one that matters.
- **572.** The rotation's records stay on the merged-away lead, so the rotation's 30-day count is unchanged — Recommended: keep, because the rotation did give out both leads.
- **573.** Moved comments give the people mentioned in them read-only access to the kept lead — Recommended: keep, because they were mentioned about that organization.
- **574.** The merge result names files and comments in its summary but doesn't count them — Recommended: keep, because the summary is enough.
- **820.** A role typed in Edit details (or from an import or N8N) becomes the main contact's role; a title such as "Executive Director" becomes Other with the title in notes — Recommended: keep, because imports bring free text.
- **824.** Every new contact email is checked against other live leads' blocks (do not call, paused, do not email, Email allowed No) — Recommended: keep, because it protects people who asked not to be contacted.

### Sources (19)

- **111.** Who gets the leads from a campaign import (now the rotation, unit 3.3), and how "Create lead from this call" names the lead (JustCall's contact name for the call, else the number) and gives it to the rep who made the call — Recommended: keep, because the rotation is the user's rule and the caller is the natural owner (rename by hand when JustCall's name is a person's).
- **293.** The older rules "N8N leads arrive New and unassigned" and "the campaign import assigns nobody" are read as replaced by the rotation — Recommended: confirm, because the user chose the rotation for imports, hand-adds, N8N and the campaign import.
- **296.** A rep's own hand-added organization goes to the rotation by default and can leave the rep's sight — Recommended: keep the rotation default (the user's rule), because the rep can still pick themselves on the form.
- **107.** A waiting call attached by an import counts in full, so the imported lead can start at the call's status — Recommended: keep, because attaching from Review already works that way.
- **108.** After an import, every waiting "matched no lead" call whose number now has exactly one lead is attached — Recommended: keep, because it also picks up leads added by hand since the call.
- **109.** Two campaign contacts with the same number make one lead; the second is listed as "already here" — Recommended: keep, because the CRM works by phone number.
- **110.** A number whose only lead is in Trash gets a new lead unless that lead is do not call; paused numbers are skipped — Recommended: keep, because a do-not-call lead in Trash must still block the number.
- **290.** Pending or disabled people can be put in the rotation but receive nothing until approved — Recommended: keep, because the rule lets admins add them ahead of time.
- **291.** A CSV row whose "Assigned rep" names nobody known stays unassigned with its Review item, not given to the rotation — Recommended: keep, because the file meant a specific person.
- **292.** The rotation's order and 30-day count include only leads the rotation gave — Recommended: keep, because hand assignments would skew the rotation.
- **294.** Existing unassigned organizations filled by an import aren't assigned then; the "Assign unassigned leads" button covers them — Recommended: keep, because an import shouldn't reassign old records.
- **295.** Whoever triggers an assignment gets no bell for a lead given to themselves — Recommended: keep, because people aren't told about their own actions.
- **870.** Conversion by source counts leads now in Trash, and a merged-away duplicate counts as added — Recommended: keep, because the source really did bring them in.
- **872.** "API" is kept as a source name that nothing sets yet and is hidden until used — Recommended: keep, because the API only reads today.
- **873.** A rep's Conversion by source counts leads they own now; "Leads added" counts by creation time — Recommended: keep, because it is simple to explain.
- **874.** File, campaign and workflow names in a lead's source detail show to admins and the importer only — Recommended: keep, because reps don't see other people's imports.
- **875.** Old campaign imports were matched to their source by the batch name — Recommended: keep, because there was nothing better to match on.
- **880.** (lead source, unit 4.3b) The check on allowed source values now runs before old leads were filled in; both trial runs passed — Recommended: accept, because it only ever writes allowed values.
- **112.** Live check: run a campaign import and see where JustCall keeps the company name, that do-not-call numbers leave the campaign and that waiting calls move to the new lead — Recommended: run it at the first real import on production, because the staging site no longer exists (decisions.md, "Hosting", 2026-12-23).

### Sheets and exports (15)

- **669.** The full export leaves out secret columns by their names only, so a future secret column with another name would be exported — Recommended: keep an explicit list of secret columns, because a leak in a backup file is hard to undo.
- **661.** File links in the full export expire after 10 minutes, not 24 hours, because the files rules say "minutes" — Recommended: keep 10 minutes, because a fresh download takes one click and short links are safer.
- **662.** The full export leaves out columns whose names look like secrets and the permission evidence field — Recommended: confirm, because secrets must never be in a download.
- **244.** Download CSV is in the bulk bar for the selection as well as above the table for the whole filter — Recommended: keep both, because the rule names the bulk bar and people already use the other.
- **663.** Any admin can download any full export, not only the one who started it — Recommended: keep, because admins already see all data.
- **664.** File links are a column in the files list rather than a separate file — Recommended: keep, because one file is easier.
- **665.** Downloads of the full export are recorded too and show in the users' history — Recommended: keep, because who took the data out matters.
- **666.** Cells starting with = + - @ get an apostrophe, as in the other downloads — Recommended: keep, because it protects anyone opening the file in Excel.
- **823.** Download CSV keeps its columns, main contact only — Recommended: keep, because the columns match the import.
- **861.** A full export to a Sheet writes times in US Eastern while the zip keeps world time — Recommended: keep, because a Sheet is read by people (see 668 for the zip).
- **862.** People added to the live reporting Sheet get no email from Google — Recommended: let Google email them, because otherwise nobody knows it exists.
- **863.** Admins and social@ can both disconnect the live Sheet (this only forgets the link) — Recommended: keep, because disconnecting loses no data.
- **864.** Sending to a Google Sheet and connecting or disconnecting are now recorded in the audit log — Recommended: confirm, because data leaving should be visible.
- **865.** The Google Sheets work was rebuilt on a newer staging so it included the full export — Recommended: confirm, because the Sheets rule needed the full export.
- **888.** The record of what was sent for scoring (not the transcript) stays in the zip and Sheet exports — Recommended: confirm, because it holds no conversation text.

### Follow-up and drafts (140)

- **10.** When a lead moves to another rep, tasks people added by hand stay with the old owner (follow-up steps do move) — Recommended: move open hand-added tasks to the new rep too, because the new rep now works the lead and the old one may no longer see it.
- **86.** What goes to Anthropic for the other four emails: the 3 newest call transcripts, the 4 newest sent emails and 4 newest replies (written addresses and phone numbers removed), the organization's name, the contact's first name and which step it is — Recommended: keep, because the draft needs the history and written contact details are removed first.
- **8.** Marking a lead do not call cancels its Call back, Send info and Follow up tasks but leaves Custom tasks open — Recommended: keep, because a custom task may not be outreach and calls and emails are refused anyway.
- **39.** Unmatched mail that looks automatic (newsletters, auto-replies, no-reply senders, colleagues) is skipped; people writing from unknown addresses go to Review — Recommended: keep, because sending all of it to Review would flood admins.
- **66.** The five default follow-up templates are still a first draft — Recommended: have Hunza read them once on Settings, Follow-up email templates, because emails fall back to them when no AI draft is ready.
- **80.** For a lead that can't be emailed (do not call, paused, do not email, no working email, in Trash) nothing goes to Anthropic and no draft is made — Recommended: keep, because no data should leave for an email that can't be sent.
- **99.** The Meeting booked follow-up ends when the morning-of step is done, with no "Log how the meeting went" step — Recommended: keep, because since Run 3 a passed meeting stays flagged on Today until its outcome is logged.
- **139.** The CRM link in the calendar invite's description is visible to the lead — Recommended: move it to a private part of the event that only the company calendar sees, because the lead shouldn't see internal addresses.
- **271.** Meetings booked on hunza.k's calendar before the company calendar existed are marked "No longer synced" though they sit on that calendar — Recommended: adopt them so they keep syncing, because they are on the calendar the CRM now uses.
- **281.** Completing a follow-up call step directly on the server still counts as a silent No answer (only the screens ask for an outcome) — Recommended: make the server ask for an outcome too, because every way in should behave the same.
- **335.** Business days skip only weekends, so a task can fall on New Year's Day or another holiday — Recommended: skip US federal holidays too, because a call on a holiday is wasted.
- **342.** Meeting booked with a typed time sends the invite without checking Hunza's calendar for clashes — Recommended: add a free/busy check on that path, because a double-booked Hunza is costly.
- **344.** Since Run 3 the server refuses Email requested without an address and the bell offers "Add email" (the build lead's decision in decisions.md, "Run 3 (3.19b): a cancelled meeting at the agreed time is not a pending slot", waiting for your confirmation; bulk changes are question 348) — Recommended: confirm, because an email step with no address can never be sent.
- **348.** A bulk change (or the board's bulk change) to Email requested isn't refused on leads with no address — Recommended: refuse it in bulk too and report those leads as skipped, because it makes email steps that can't be sent.
- **354.** Leads moved to Meeting booked without a time before Run 3 keep an old agreed time that Today, the bell and Emails due still show — Recommended: clear them once, because those screens show a wrong time.
- **460.** No answer or Voicemail logged on a paused Meeting booked follow-up ends it and starts No answer — Recommended: leave a paused meeting follow-up paused, as a running one is left alone, because a missed call shouldn't cancel a booked meeting's steps.
- **463.** A lead paused after a reply shows "No due date" on lists, the Work panel and the Nurture page — Recommended: show a "Paused after a reply" state instead, because "No due date" hides why.
- **9.** Deleting a task removes it for good, with a "Task deleted" line kept on the timeline — Recommended: keep, because the timeline keeps the record and reps can't delete follow-up steps anyway.
- **11.** A rep can make tasks only for themselves; an admin can give a task to anyone who can see the lead — Recommended: keep, because handing out work is an admin or "Can assign reps" job.
- **12.** Call and Email on a task row show only to the task's owner or an admin — Recommended: keep, because everyone else has the record's own buttons.
- **13.** The one-click "Call back" appears only on JustCall call lines in the timeline — Recommended: keep, because that is where a call back is asked for.
- **15.** The bell counts only a person's own tasks, admins included (no team-wide count) — Recommended: keep, because admins see everyone's tasks on Today and in the daily digest.
- **16.** Opening the bell marks the new tasks it shows as seen; rows stay listed until the panel closes — Recommended: keep, because that is how most apps behave.
- **18.** The task list also records who assigned a task and when, so a re-assigned task counts as new for its new owner — Recommended: keep, because otherwise the new owner's bell would not ring.
- **24.** Who counts as "someone else" for "Lead assigned to you" (a call claiming a lead, "Assign to me" and self-assignment notify nobody) — Recommended: keep, because people aren't told about their own actions.
- **25.** Opening the bell doesn't mark notifications read; tapping one does, and "Mark all read" clears the rest — Recommended: keep, because a quick glance shouldn't lose unread items.
- **27.** A notification keeps showing the organization's current name even after the lead went to another rep — Recommended: keep, because only the name shows, nothing else about the lead.
- **41.** Reply goes to the email's Reply-To address, else its sender, never the lead's working email — Recommended: keep, because that is where the person asked to be answered.
- **42.** Dismissed Review emails lose their text, but sender, subject and date are kept out of sight so the email doesn't come back — Recommended: keep, because a dismissed email reappearing would be worse.
- **43.** A reply from a lead in Trash goes to Review, not onto the trashed lead — Recommended: keep, because a trashed lead shouldn't be worked until it is restored.
- **44.** Emails that match no lead are shown to admins only — Recommended: keep, because they may be about another rep's lead.
- **45.** Long emails are folded after 700 characters on the timeline, with "Show the whole email" — Recommended: keep, because it keeps the timeline readable.
- **48.** Logging the same outcome again ("No answer (again)") and how repeats on the same day count — Recommended: keep, because it records every try without moving the follow-up twice.
- **52.** Steps are due at Settings' times of day (11:00 AM and 3:00 PM Eastern by default) — Recommended: keep, because admins can change the times on Settings.
- **53.** A step belongs to the lead's rep and moves with the lead to a new rep — Recommended: keep, because the new rep now owns the follow-up.
- **54.** Closed for now hides the lead from Today, the overdue filter and the bell's tasks; notifications about it still show — Recommended: keep, because that is what "closed for now" means.
- **55.** Callback requested and Missed meeting are on the Interested list; Nurture isn't — Recommended: keep, because those leads are still warm.
- **56.** A JustCall disposition always writes a timeline line, even when it repeats the current status — Recommended: keep, because the follow-up rules say every attempt lands on the timeline.
- **58.** A status change that moved the follow-up has no Undo; the rep logs the right outcome instead — Recommended: keep, because a plain change back can't restore the follow-up.
- **61.** Sending an email from a step marks the step done (ticked by default), nurture's call-and-email check-ins included — Recommended: keep, because the rep can untick it to call first.
- **62.** A blank the CRM can't fill (such as the agreed time) stays in red and blocks Send — Recommended: keep, because an email with a blank in it shouldn't reach a client.
- **63.** The callback track is named "Callback requested" and step rows carry a small "Follow-up" chip — Recommended: keep, because every track reads as the outcome that started it.
- **64.** An email opened outside a step offers the lead's follow-up template while nothing is typed — Recommended: keep, because the rep chooses instead of having text forced in.
- **65.** If a step changed while its email was being written, the email still goes and the toast says the step wasn't marked done — Recommended: keep, because the rep pressed Send on purpose.
- **75.** The AI draft is made by a background job about a minute after the call transcript arrives, not the instant it arrives — Recommended: keep, because a slow AI service then never holds up JustCall's call reports.
- **77.** An Email requested logged in the CRM is drafted from the lead's latest call in the previous 12 hours — Recommended: keep, because a request logged later than that is rarely about the same call.
- **79.** The compose panel opens with the AI draft and offers "Use the template instead" and back; the choice isn't saved — Recommended: keep, because the rep stays in control of every word.
- **82.** The room allowed for the AI's answer was raised from about 1,100 to about 3,000 words — Recommended: keep, because a cut-off answer falls back to the template and the extra cost is small.
- **84.** The other four follow-up emails are drafted from the start of the Eastern day before they are due — Recommended: keep, because the draft is fresh yet ready for a rep working a day ahead.
- **85.** A new call or reply after a draft was made brings a new draft, at most 3 per step — Recommended: keep, because the email should answer what the client said last.
- **87.** The CRM now keeps the text of every email sent from a lead (before, only the subject) — Recommended: keep, because later drafts need it to avoid repeating what was said.
- **97.** A meeting less than a day away still gets the "day before" confirmation email straight after the invite — Recommended: skip that confirmation when the meeting is less than a day away, because the lead has only just received the invite.
- **98.** The morning-of call is due at the first time of day but no later than an hour before the meeting — Recommended: keep, because early meetings still get their call.
- **101.** Missed meeting's timing counts from when it is logged; Day 2, 3 and 7 follow at the first time of day, Sundays counted — Recommended: keep, because it follows the user's follow-up diagram.
- **103.** A lead who answers during Missed meeting gets the new outcome's follow-up; Interested just stops it — Recommended: keep, because each outcome already has its own track.
- **114.** Going live didn't announce leads and steps that were already overdue — Recommended: keep, because a bell full of old items on day one would help nobody.
- **115.** Nobody is told when an unassigned lead goes past its due date — Recommended: keep, because since Run 2 unassigned leads show in the Review state for admins.
- **116.** The admin digest lists everyone with overdue follow-up steps (admins too) and counts only follow-up steps; "Run now" sends today's digest once — Recommended: keep, because it counts the same way as the bell.
- **117.** A step due straight away (such as "Send the email within 15 min") rings the rep's bell about a minute later — Recommended: keep, because it is a useful reminder if the rep got pulled away.
- **118.** Read notifications are deleted 30 days after they arrived, not after they were read; unread ones are never deleted — Recommended: keep, because it is simple and nothing unread is lost.
- **120.** Read and unread in the Sales inbox are per person and separate from the timeline and the bell; everything was unread at go-live — Recommended: keep, because each person's inbox should show what they haven't opened.
- **122.** Emails due lists follow-up email steps due today or overdue, not tasks people added themselves — Recommended: keep, because only steps have a template or draft to open.
- **123.** An email counts as answered once a Reply was sent from the CRM in its thread; replies sent from Gmail itself aren't seen — Recommended: keep, because the CRM can only see what it sends.
- **126.** The company phone is one US ten-digit number set by admins, with no extension — Recommended: keep, because the signature needs only the main line.
- **128.** A "Draft with AI" draft lives only in the compose panel; nothing is kept until the email is sent — Recommended: keep, because unsent drafts needn't be stored.
- **129.** Draft with AI is offered in every email to a lead, not on Instantly replies or emails to unknown addresses, and at most 20 times in 10 minutes — Recommended: keep, because there is nothing to draft from in those cases.
- **135.** There is no "Cancelled" status; a cancelled meeting is answered with Missed meeting, keeping the status, or another status — Recommended: keep, because those choices cover it without a new status.
- **137.** Booking offers the next ten weekdays, every 30 minutes from 9 to 5 in the lead's time, 15 to 60 minutes long, holidays not skipped — Recommended: keep, because the rep simply picks another day around a holiday.
- **140.** A lead marked do not call or do not email after booking keeps the meeting; the CRM doesn't cancel it — Recommended: keep, because the rep should decide whether the meeting still happens.
- **148.** Reps see unassigned Nurture leads too, as on the Interested list — Recommended: keep, because it matches the rest of the app.
- **149.** "Last contact" on the Nurture page counts any call (answered or not), CRM emails, replies, Instantly conversation emails and logged outcomes — Recommended: keep, because every try is contact effort worth seeing.
- **150.** "Check-ins done" on the Nurture page counts every nurture round; the Follow-up panel counts the current round only — Recommended: keep both, because the page shows history and the panel shows this round.
- **154.** The Nurture page counts any status change as "Outcome logged", with or without a note (the build lead's reading) — Recommended: keep, because a plain status change now counts as an outcome everywhere.
- **155.** When an admin clears do not call and the lead returns to its earlier status, no follow-up starts — Recommended: keep, because clearing is a correction, not a new call.
- **156.** A bulk change to a status the lead already has changes and logs nothing — Recommended: keep, because a bulk Nurture could otherwise tick off every selected lead's due check-in.
- **157.** Undo on the status toast doesn't count as a call result — Recommended: keep, because undoing a slip isn't another try.
- **162.** Every Meeting booked lead whose meeting time has passed counts as overdue, however old — Recommended: keep, because Run 3's Verify card clears them as reps log what happened.
- **163.** "First calls" means a lead with a rep and a phone, not do not call, status New, never called, no outcome and no running follow-up — Recommended: keep, because that is exactly "never touched".
- **164.** Overdue custom tasks show under "Later and other tasks" but not in the overdue count or the sidebar badge — Recommended: keep, because custom tasks may not be calls or emails.
- **165.** Today reads at most 600 tasks, so counts can run low on a very large "Everyone" view — Recommended: say on screen when the list was cut, because a silently low count misleads admins.
- **173.** The saved copy of each sent email includes the signature, as sent — Recommended: keep, because it is exactly what the client received.
- **176.** Leading spaces in signature lines are kept — Recommended: keep, because they make no difference to sent emails.
- **200.** Admins can still delete a follow-up step; reps can't — Recommended: keep, because an admin needs a way to stop a wrong follow-up.
- **201.** Moving a step that was created late counts the later steps from its actual due date — Recommended: keep, because the spacing the rep sees stays the same.
- **202.** On the Meeting booked track, moving a step leaves the day-before and morning-of steps tied to the meeting time — Recommended: keep, because those depend on the meeting, not on the step.
- **203.** A rep can change a follow-up step's type through Edit (for example to Custom), which renames it — Recommended: block type changes on follow-up steps, because it lets a rep step out of the sequence.
- **211.** The booking panel's day tabs follow the lead's days, with no zone label — Recommended: keep, because the offered times are in the lead's day.
- **224.** A later follow-up step can outrank a rep's own task, so the lead leaves the Due today and Overdue filters — Recommended: keep, because the task still shows in Today's other tasks.
- **227.** A booked meeting whose time has passed stays a "missed agreed time" until the status changes — Recommended: keep, because Run 3's Verify and Reschedule handle it.
- **228.** A meeting lead shows twice on Today: the meeting row and its preparation step — Recommended: keep, because they are two different things to do.
- **229.** Custom tasks never count toward a lead's next step or block a first call — Recommended: keep, because they may not be outreach.
- **230.** A lead paused for sharing a do-not-call lead's number keeps its follow-up; steps are held until the Review item is resolved — Recommended: keep, because the pause is temporary and usually resolved quickly.
- **234.** The follow-up job's report repeats "N due steps on stopped contacts held back" every 30 seconds — Recommended: keep, because it is only in the admins' job log.
- **273.** Reps see and can change meetings on their leads even when an admin booked them — Recommended: keep, because the rule says the CRM still shows the meeting to the rep.
- **276.** The note about disconnected calendars after the switch is shown to admins only — Recommended: keep, because the rule says reps see no calendar connection.
- **277.** Reschedule, Cancel and Log outcome on a meeting follow who may edit the lead (so any rep on an unassigned lead) — Recommended: keep, because it matches who may work the lead.
- **283.** The toast names the organization ("No answer logged for Acme. Next: …") — Recommended: keep, because toasts appear from lists with many leads.
- **284.** Nurture rows now show the phone next to the Call icon — Recommended: keep, because reps see who they are calling.
- **285.** Statuses outside the outcome buttons keep "Moved X to S."; outcome statuses read "… logged" — Recommended: keep, because only outcomes are logged calls.
- **320.** The due filters on Organizations and Interested leave out Closed for now leads, even with a rep's own task open on one — Recommended: keep, because it matches Today.
- **330.** Not connected during a running follow-up adds "Try again" beside the track's open step, so the rep has two open calls — Recommended: keep, because the one due first is the one shown as next.
- **331.** Meeting booked completes the Interested task, although rule 4 lists it among things that cancel it — Recommended: keep "completed", because booking a meeting is the task's goal.
- **333.** Interested set without a logged outcome (Instantly's event, a CSV import, Undo) creates no default next-step task — Recommended: keep, because those aren't calls the rep just made.
- **334.** "Day 2" means two business days after the outcome (Thursday to Monday) — Recommended: keep, because it gives the lead a day to breathe.
- **336.** A rep can't delete or reopen a default next-step task; an admin can delete — Recommended: keep, because it matches follow-up steps.
- **337.** An admin logging Interested on a rep's lead gives the task to the lead's rep — Recommended: keep, because the rep works the lead.
- **338.** Default next-step tasks are marked in the database, not recognised by their title — Recommended: keep, because a renamed task then stays a default task.
- **343.** Email and invite steps can't be completed by hand; only sending completes them — Recommended: keep, because a step marked done must mean the email went.
- **345.** Booking or rescheduling through Book a meeting closes the open invite step — Recommended: keep, because Google sends the invite.
- **346.** Missed invitations stay on Upcoming with Verify and Reschedule for 14 days; the status stays Meeting booked — Recommended: keep, because two weeks is long enough to sort it out.
- **347.** A meeting cancelled at the agreed time isn't pending, and logging Meeting booked again at that same time is refused — Recommended: confirm, because it stops re-inviting a lead who cancelled.
- **350.** (meetings, Run 3) Logging the same time again on a cancelled meeting creates reminders for it — Recommended: keep, because the rep has re-confirmed that time.
- **353.** (meetings, Run 3) The check just before sending an invite uses the real clock, not a test clock — Recommended: keep, because it only affects testing.
- **355.** Some steps can't be completed by hand (a cancelled meeting's later emails, an invite for a past time) until another outcome is logged or an admin deletes them — Recommended: keep, because logging the next outcome closes them.
- **445.** "Open step" from the dock leaves one extra Back entry after the side panel closes (documented) — Recommended: keep, because it is a small annoyance only.
- **462.** A second reply while the follow-up is paused writes a timeline line but rings no bell — Recommended: ring the bell for every reply, because a lead writing again may have something new.
- **464.** Instantly's reply event still moves the status to Email requested as well as pausing — Recommended: keep, because Instantly is on the back burner.
- **465.** The End dialog's main row: Email requested, Callback requested, Meeting booked, Interested, Not interested, Nurture, Closed for now; the rest under More — Recommended: keep, because those are the likely answers to a reply.
- **467.** A paused Meeting booked invite step isn't closed as a missed invitation until the follow-up resumes — Recommended: keep, because the lead replied and the rep must act first.
- **468.** When two leads are merged, a paused follow-up on the other lead stays paused on the kept one — Recommended: keep, because the reply that paused it still needs an answer.
- **469.** Paused rows say "Was due [date]" even when the date is still ahead — Recommended: say "Set for [date]" for future dates, because "was due" on a future date is wrong.
- **810.** Meeting emails are drafted from the start of the Eastern day before they're due; after 3 drafts a further move of the meeting isn't redrafted — Recommended: keep, because the note names the meeting the draft was written for.
- **811.** When a meeting is cancelled in Google Calendar and the rep hasn't answered yet, its confirmation and link drafts are still made — Recommended: have those drafts say the meeting was cancelled, because a confirmation for a cancelled meeting is wrong.
- **812.** A morning-of draft that leaves out the meeting link, or adds another link, is only flagged in the note — Recommended: have the CRM add the meeting link when it is missing, because the email's whole point is the link.
- **815.** Meeting steps are re-checked about every 2 minutes after the meetings sync — Recommended: keep, because it is a small cost, not a fault.
- **816.** The confirmation email's AI instructions state that the invite was sent — Recommended: keep, because since Run 3 the calendar invite always goes first.
- **817.** Drafts stop while a follow-up is paused and are made on the next run after it resumes — Recommended: keep, because a paused lead shouldn't get a fresh draft.
- **46.** Live check: replies into the CRM right after release (reconnect hunza.k@, reply from a test mailbox, Reply, Review, newsletters ignored) — Recommended: run it at the next production release if not yet done, because reading replies needs the reconnect.
- **59.** Live check: follow-up tracks on a test lead (No answer, Callback requested, completing a step, a JustCall "No Answer") — Recommended: run it on production, because the staging site no longer exists and times now show in Eastern.
- **67.** Live check: the Follow-up panel and templates (log Email requested, send from the template, see the next step) — Recommended: run it on production, skipping the old "Your details" phone step, because emails are now signed by Hunza Khan.
- **83.** Live check: the AI draft for the first email after a real JustCall call with "Email Requested" — Recommended: run it on production and read the draft against the call, because nothing invented may reach a client.
- **90.** Live check: the AI drafts for follow-up emails on a test lead with a call, a sent email and a reply — Recommended: run it on production, because only real transcripts show whether drafts use the history well.
- **105.** Live check: log Meeting booked with a time and Missed meeting on test leads, check the steps, the emails and a JustCall "Appointment Booked" — Recommended: run it on production using today's flow (calendar invite, AI drafts), because the written steps predate Run 3 and the staging site is gone.
- **119.** Live check: a step due in two minutes rings the bell by itself, "Past its due date" and the digest arrive, and Settings, Scheduled jobs shows the four jobs' first runs — Recommended: run it on localhost now and on production after the release, because the staging site no longer exists.
- **124.** Live check: a reply shows in the Sales inbox within a minute, unread for each person, Reply stays in the same conversation, and Emails due opens its template — Recommended: run it on localhost now and on production after the release, because the staging site no longer exists.
- **131.** Live check: Draft with AI on a lead with history, with and without an instruction, then send one and a Sales inbox reply — Recommended: run it on production and judge a few drafts for tone, checking they now sign as Hunza Khan (unit 3.23), because the staging site no longer exists.
- **152.** Live check: open the Nurture page as a rep and an admin, compare the count with the board's Nurture column, try the owner filter and note how fast it loads — Recommended: run it on production, because speed with real numbers is unmeasured.
- **153.** Live check: the Nurture page on a real phone (cards, no sideways scrolling, dark mode) — Recommended: run it on production, because it was only checked in a test browser.
- **14.** Live check: tasks (create, complete, do not call cancelling outreach tasks) — Recommended: run it on production, noting the due label is now Eastern, because it was only checked in test browsers.
- **26.** Live check: notifications (a lead given to a rep rings their bell live, "Wrong / Bad Number", "Mark all read" across devices, an unknown caller) — Recommended: run it on production, because live delivery across devices was never seen for real.

### Overview and analytics (40)

- **480.** Won was added as a status and a state (unit 4.1b), the build lead's choice, waiting for your confirmation — Recommended: keep Won, because the reporting rules count deals won and the revenue from them.
- **423.** A JustCall "Appointment Booked" that arrives on its own credits nobody; attached from Review or picked on the caller card it credits whoever did that — Recommended: credit the call's agent, because the rep on the call booked the meeting.
- **476.** Open leads whose close date has passed sit in no total, only in a footnote — Recommended: roll them into this month with a mark, because an open deal with a past date is still expected now.
- **482.** A later JustCall disposition (for example No Answer) still moves a lead off Won — Recommended: protect Won and only note the disposition, because one missed call shouldn't un-win a deal.
- **493.** Celebrations name the organization to every approved user, including reps who can't open that lead — Recommended: name the rep and the win but not the organization for those reps, because reps don't see other reps' organizations elsewhere.
- **582.** A merge now keeps the kept lead's deal value and fills blank deal fields from the other, named in the "Merged from" line (fixed at the merge) — Recommended: confirm, because the duplicates rule says blanks are filled from the other.
- **606.** Restoring a merged-away lead from Trash makes Forecast count the deal twice — Recommended: have the merge clear the copied values on the merged-away lead, because Restore shouldn't double the forecast.
- **412.** A lead with the do-not-call flag counts 0 in the forecast whatever its status — Recommended: keep for open leads, because they can't be worked (Won leads are question 481).
- **413.** Should Nurture count as "not counted" in the forecast? — Recommended: keep the percentage per status and set Nurture to 0% on Settings if wanted, because that is already an admin setting.
- **414.** Deal columns on the list show only on very wide screens — Recommended: keep, because a column chooser is a bigger build.
- **415.** Changes to win chances on Settings are recorded on each status (who and when) rather than in the users' history — Recommended: keep, because the audit log now records changes too.
- **424.** The leaderboard shows approved reps only; admins such as Hunza have no goals — Recommended: keep, because admins aren't measured against reps.
- **426.** A goal change always applies from today; it can't be back-dated or scheduled — Recommended: keep, because back-dating would change past results.
- **427.** The meetings numbers link to the Meetings page, which isn't exactly "booked this week" — Recommended: add a "booked this week" filter there, because the number and the list should match.
- **431.** "Connected" means JustCall marked the outgoing call answered (older calls: 30 seconds or more) — Recommended: keep, because it is JustCall's own answer.
- **432.** Weeks run Monday to Sunday — Recommended: keep, because it matches the working week.
- **433.** A status move counts for the person who made it; moves by JustCall or the CRM count for the lead's rep now; admins appear when they have activity — Recommended: keep, because it credits the work to people.
- **435.** How follow-up discipline is measured; "No next step" is "—" for past periods because no daily snapshot is kept — Recommended: keep, and add a nightly snapshot later if history is wanted, because today's number is what matters most.
- **436.** Emails sent and replies are counted per sender, and the reply rate is by lead (leads emailed that wrote back) — Recommended: keep, because a lead-based rate isn't skewed by long threads.
- **437.** The team average on a rep's trend divides past weeks by today's headcount — Recommended: keep, because the team is small and stable.
- **471.** A rep's "Team" totals include unassigned and other reps' leads as bare numbers with no links — Recommended: keep, because the rep sees the team's size without other people's leads.
- **473.** Forecast shows months only, not quarters or years — Recommended: keep for now, because the rule asked for monthly.
- **475.** Leads paused by a do-not-call phone match (their own flag off) still count as open in the forecast — Recommended: keep, because the pause is temporary until Review sorts it out.
- **477.** Forecast's "Won so far" goes to the lead's current rep, not whoever moved it to Won — Recommended: keep, because the forecast follows who owns the lead now.
- **483.** Won is pinned on the board by default, but people with saved pins find it in the Parked rail — Recommended: keep, because their own pins are respected.
- **485.** Tasks people added on a Won lead are hidden from Today and the bell, as for Closed for now — Recommended: keep, because a won deal needs no chasing.
- **490.** Contest participants see that contest's standings with names and numbers — Recommended: keep, because a contest needs a visible scoreboard.
- **605.** The admin "By person" table scrolls sideways inside its own box on a phone (the page doesn't) — Recommended: keep, because the page itself fits.
- **611.** Moves to Won with no person behind them are credited to the lead's current rep — Recommended: keep, because nothing sets Won automatically today.
- **621.** After a user merge, both accounts' goals sit on the kept account and the latest-dated one wins — Recommended: keep, because it affects only Hunza's one merge.
- **630.** A JustCall disposition applied by a person (Review or the caller card) fires a celebration naming them — Recommended: keep, because they did the work of applying it.
- **631.** A user merge deletes celebrations of the person's own moves and collapses duplicates — Recommended: keep, because otherwise they would show twice.
- **641.** Sales Analytics and the scorecard judge a step completed while paused against its original due time — Recommended: keep, because pauses are short and rare.
- **720.** Overview's "Change since last week" rebuilds last week from today's values with each lead's status then, and its change columns open no list — Recommended: keep, because a snapshot table can come later if needed.
- **723.** The team numbers a rep sees on the Overview (averages, the team goal total) are bare numbers with no links — Recommended: keep, because the rows behind them are other people's.
- **724.** The 7-day average covers the seven calendar days before today, weekends included — Recommended: keep, because it is simple and steady.
- **725.** Emails sent, meetings booked and goal counts are listed on the Overview itself, as no page lists them by when and by whom — Recommended: keep, because it works without a new page.
- **726.** Texts show "—" with "Texts come with the SMS unit" — Recommended: keep, because texting is on hold.
- **727.** The Won row's weighted value is the full amount won — Recommended: keep, because Won counts 100%.
- **887.** Sales Analytics' Coaching group counts scored calls made or taken; the Calls group counts outgoing only — Recommended: keep, and label each group, because both numbers are useful.

### Audit and API (43)

- **275.** Disconnecting the shared mailbox also stops meeting booking when the company calendar is hunza.k@ (they share one Google permission) — Recommended: warn before Disconnect and keep the calendar working, because disconnecting email shouldn't silently break booking.
- **29.** The shared mailbox keeps sending after hunza.k's CRM account is removed or disabled — Recommended: keep, because the company mailbox shouldn't stop when a CRM login changes.
- **260.** In merging Hunza's two accounts, hunza.k@ (the shared sender, signed in daily) stays the main email, done by another admin — Recommended: yes, because hunza.k@ sends every email.
- **262.** Removing someone's extra sign-in email doesn't end sessions that signed in with it — Recommended: end those sessions, because removing an email should cut off access at once.
- **265.** When an admin account is merged into a rep's, its admin-only notifications move to the rep's bell — Recommended: drop admin-only notifications when the kept account is a rep, because reps shouldn't see admin-only items.
- **270.** Any properlypr.com account can be connected as the company calendar (the chooser opens on Hunza's) — Recommended: lock it to hunza.k@, as the shared mailbox is, because an admin connecting their own calendar by mistake would put meetings in the wrong place.
- **274.** Reconnecting the company calendar with a different account leaves upcoming meetings unsynced, with no warning — Recommended: refuse a different account while upcoming meetings exist (not needed if 270 locks the account), because meetings would silently stop syncing.
- **685.** Webhook addresses may be plain http and private addresses are allowed in production — Recommended: require https and refuse private addresses in production, because lead data shouldn't travel unencrypted.
- **31.** The practice data on developers' computers has hunza@ but not hunza.k@, so no practice account can connect the shared mailbox — Recommended: add hunza.k@ as Hunza's second email in the practice data, because that matches the live setup since unit 3.31.
- **261.** Admins can't change their own sign-in emails either — Recommended: keep, because nobody should change their own access.
- **263.** Name and picture come only from the main account's Google profile — Recommended: keep, because one person should look the same everywhere.
- **266.** First sign-in and "Add user" at the same moment could make one address two people (documented) — Recommended: keep as documented, because it needs two actions in the same second.
- **267.** After a merge, old history lines show the kept account's name, so some read "A approved A" — Recommended: keep, because it affects only Hunza's one merge.
- **268.** The calendar connect screen suggests the main email, not the Google account the person signed in with — Recommended: keep, because the company calendar is Hunza's main account (see 270).
- **400.** A practice or preview database that ran the account-merge change under its early number fails the next update — Recommended: reset such databases, because production and staging are unaffected and the rest hold test data.
- **500.** A shared or preview database that ran the comments change under its early number needs a reset before the next update — Recommended: reset any such database, because production, staging and local development data are unaffected.
- **680.** The API has no texts and no "text received" event (the texting unit is on hold) — Recommended: add them when texting resumes, because the platform rules ask for them.
- **681.** Instantly campaign emails and replies aren't in the API or its events — Recommended: keep, because Instantly is on the back burner.
- **682.** Every API key sees everything an admin sees; no per-key limits or rep-level keys — Recommended: keep for now, because only admins make keys.
- **686.** The API's limit of 600 requests a minute allows a burst of 600, then 10 a second — Recommended: keep, because it is fair and simple.
- **700.** A big bulk selection is recorded as several audit rows, one per batch — Recommended: keep, because each row is still correct.
- **701.** Downloading the audit log's own CSV is recorded — Recommended: keep, because taking data out should be visible.
- **702.** Review items raised by the CRM's own checks and read marks aren't in the audit log — Recommended: keep, because they aren't changes someone made.
- **703.** The audit log is kept forever, with no archive — Recommended: keep until it grows large, because the user chose "kept forever".
- **704.** A rep opening the audit log gets the in-app "not found" page — Recommended: keep, because a rep sees nothing they shouldn't.
- **705.** Comment text is stored in the audit log (up to 2,000 characters) — Recommended: keep, because it shows what was changed.
- **741.** A workflow "rep assigned" rule doesn't fire for a lead created with a rep already chosen — Recommended: keep, because creation already has its own moment.
- **742.** A workflow rule's task is a Custom task, so it never replaces the follow-up call as the next step — Recommended: keep, because rules add to the follow-up, not replace it.
- **743.** A rule's notification or task for someone who can't see the lead is skipped and noted in the run log — Recommended: keep, because it would otherwise leak the lead.
- **744.** When a change and the follow-up both move the lead, "status changed to" rules for either status run, each once — Recommended: keep, because both things really happened.
- **745.** Moving a lead out of Won isn't "reopened" — Recommended: keep, because leaving Won is usually a correction.
- **746.** A rule's task on a Closed for now or Won lead shows only on the record, with the editor's warning — Recommended: keep, because Today leaves those leads out on purpose.
- **747.** A rule's "due in N days" counts business days (Monday to Friday, Eastern) — Recommended: keep, because tasks shouldn't fall on weekends.
- **762.** Ending a paused follow-up and the follow-up then moving the lead again sends two "status changed" events — Recommended: keep, because both changes happened.
- **763.** The API request log hides anything that looks like an API key, sometimes a little too much — Recommended: keep, because hiding too much is safer than too little.
- **770.** After a user merge, the workflow run log still shows the old person's name in text written earlier — Recommended: keep, because it is history.
- **771.** A workflow rule's bell notification is recorded in the audit log as a workflow notification — Recommended: keep, because it says who caused it.
- **781.** The audit log hides the hidden parts of webhook addresses, so an edit there shows only "address changed" — Recommended: keep, because those parts are secrets.
- **782.** When the meetings job closes a paused step because the meeting was already booked, the resume is credited to the system — Recommended: keep, because no person did it.
- **783.** Resuming a paused follow-up by completing the step or sending the invitation is credited to the person — Recommended: keep, because they did it.
- **784.** An old test database may hold audit rows under renamed action names — Recommended: expect a database reset, because the staging site was removed (decisions.md, "Hosting", 2026-12-23) and production had no audit log yet.
- **868.** If the audit row for a Sheet send fails to save, the send still goes and the failure is logged — Recommended: keep, because the send itself worked.
- **890.** Scoring writes no audit row, under the same exception as AI drafts — Recommended: confirm, because no person changed anything.

### Help and layout (29)

- **2.** States split across time zones use their main zone (Texas Central, Florida Eastern and so on), so an El Paso address shows Central — Recommended: keep, because the address state is right for nearly every lead and the exceptions are small areas.
- **3.** Area codes that cover two time zones are left out, so such a lead with no state in its address shows "Lead's time unknown" — Recommended: keep, because "unknown" is safer than a wrong time for a call.
- **4.** Arizona is labelled "MST", not "MT" — Recommended: keep, because Arizona has no daylight saving time.
- **6.** Before a page finishes loading, its clocks show "--:--" and can be up to 15 seconds late — Recommended: keep, because it lasts only a moment, like the top-bar clock.
- **69.** Do not call is off the computer board and can't be pinned, but the phone's one-status list and Move to still offer it — Recommended: keep, because marking do not call from a phone is still needed.
- **71.** The board uses the whole page width, not the tables' maximum width — Recommended: keep, because a wide monitor then fits more columns.
- **72.** A person may unpin every status and see only the Parked rail — Recommended: keep, because the screen explains how to pin some back.
- **73.** Dropping a card on a Parked row works like dropping on a column: one step, no note — Recommended: keep, because Move to still offers the note.
- **91.** Pins folded to fit the window sit at the top of Parked with a small pin mark and a footer line — Recommended: keep, because it shows they are still pinned.
- **92.** Opening a folded pin opens it beside the rail and folds the pin to its left while it is open — Recommended: keep, because no column ever drops below its minimum width.
- **93.** An opened folded pin goes back to being a closed column when the window widens — Recommended: keep, because springing open again would surprise people.
- **94.** The board remembers its last width in a small note stored in the browser so the next load starts at the right size — Recommended: keep, because the note holds only a number and avoids a jumpy first view.
- **132.** The Ctrl+K search no longer offers "Emails due"; Sales inbox and then its tab is the way there — Recommended: keep, because the sidebar entry was removed at the user's request.
- **186.** The developers' list of database changes has no line for created campaigns — Recommended: add it in the next docs pass, because it changes nothing anyone sees.
- **210.** Timeline notes written before the switch to Eastern still say "PKT" in their text — Recommended: leave them as history, because rewriting old notes could change what was recorded.
- **212.** Bell rows show the Eastern time only, without the lead's time — Recommended: keep, because the bell is a short list.
- **217.** A developer note that lists old time helpers misses one the code still keeps — Recommended: add it in the next docs pass, because it changes nothing anyone sees.
- **380.** A rep opening an admin Help page sees the in-app "not found" page — Recommended: keep, because a rep sees nothing they shouldn't.
- **470.** The Forecast Help pages were written before the Help format was settled and kept at the merge — Recommended: keep, because the back-fill checked every page.
- **520.** The Interested table at 768 to 1279 pixels scrolls 100 to 140 pixels sideways inside its own box (the page doesn't) — Recommended: keep, because the Organization column stays pinned and the page itself fits.
- **521.** Below 360 pixels the phone header shows "ProperlyPR" without "CRM" — Recommended: keep, because Search, the bell and Menu keep their size.
- **522.** From 768 pixels the Interested table's Due and Agreed time cells wrap to two lines so the table fits from 1280 pixels — Recommended: keep, because it avoids sideways scrolling.
- **813.** The Help page on booking still says "the invite email within 15 minutes" — Recommended: update it to say the calendar invite does it, because that is how it works now.
- **836.** A reps Help page "Use the call script" was added — Recommended: keep, because every feature has a page.
- **891.** (dialer, unit 3.33) Older Help text says turning the dock on applies "on next load", but since 3.33 the phone button turns it on at once — Recommended: update the older wording in the docs sweep, because it is now wrong.
- **900.** The Help panel has no search box of its own; it links to the Help page, where the search is — Recommended: keep, because one search box is enough.
- **901.** The Help panel lists exact matches first (reps then admins), then the parent screen's pages — Recommended: keep, because it follows the rule's own example.
- **902.** Help can't be opened while a lead is open in the side panel — Recommended: keep, because the side panel covers the page the way the bell does.
- **74.** Live check: the board on your own computer and phone (columns, Parked rail, folding, pins across devices) — Recommended: run it on production, because screen sizes vary and it was checked only in test browsers.

## Already answered (75)

- **1.** The agreed time is typed in US Eastern: keep, or type it in the lead's own zone? — Closed: a typed time means Eastern (rule 2 of docs/done/eastern-times.md) and Eastern is the only zone (decisions.md, "The second walkthrough's R rules win", 2027-01-01; unit 3.15).
- **5.** Layout of the lead's time and "your time" (Pakistan time) in tables, cards and Today — Closed: the rep's time is now US Eastern for everyone, nothing shows Pakistan time (decisions.md, "The second walkthrough's R rules win"; unit 3.15); the wording left over is in 212 to 214.
- **7.** Live check of the lead's time beside "Your time … PKT" on phone and desktop — Closed as written: the rep's time is US Eastern now (unit 3.15; decisions.md, "The second walkthrough's R rules win").
- **17.** Today's task list order and limits (overdue, due today, next 7 days) — Closed: Today was rebuilt in sections by Run 4 (units 3.14 and 3.16; decisions.md, "Fixes from the management demo").
- **19.** Lock the record's status dropdown until the page has loaded? — Closed: the dropdown was replaced by the outcome buttons (decisions.md, "The second walkthrough's R rules win"; Run 4).
- **20.** Live check of Today and the bell with a Pakistan-midnight rollover — Closed as written: Today was rebuilt in sections (Run 4) and days are Eastern (unit 3.15; decisions.md, "The second walkthrough's R rules win").
- **21.** Should Review items that have no lead notify someone? — Closed: the user chose "B: calls notify the rep" (2026-12-24, notifications rule 8; built in unit 3.2a).
- **30.** Should the rep's name appear on emails (display name "ProperlyPR")? — Closed: every email is from "Hunza Khan" with his signature (decisions.md, "Fixes from the management demo", 2027-01-01; unit 3.23).
- **32.** Live check of the shared sender — Closed: done on production on 2026-12-31 ("test email worked", recorded in the question itself); the sign-off is now Hunza Khan's (unit 3.23).
- **47.** Should a plain status change (no note) count as a call outcome? — Closed: yes, every status change starts the follow-up (decisions.md, "A status change without a note starts the follow-up track", 2026-12-31; unit 3.7e).
- **50.** Which outcomes start no follow-up (Not connected, Requested more info, New) — Closed as asked: "Requested more info" was removed (unit 3.18), Not connected now sets a retry task (unit 3.27) and Missed meeting has its own track (unit 3.7c).
- **51.** Completing a call step by hand counts as "no answer" — Closed: Complete on a call step now asks "No answer" or "They answered" (unit 3.26; decisions.md, "Walkthrough extras adopted").
- **57.** Should the board group some of its 14 columns? — Closed: the user chose fit-to-width with a Parked rail (decisions.md, "Board layout", 2026-12-31; unit 1.2c).
- **60.** Where the rep's phone in email templates comes from — Closed: emails no longer carry the rep's name or phone (decisions.md, "5.2 becomes AI writes any email", 2026-12-31) and are signed by Hunza Khan (unit 3.23).
- **68.** How wide a window the board needs for seven pinned columns — Closed: the user chose folding ("do 1"; decisions.md, "Board width: fold pins into the rail", 2026-12-31; unit 1.2d).
- **76.** Whose name signs the AI draft — Closed: every email is signed by Hunza Khan (decisions.md, "Fixes from the management demo"; unit 3.23).
- **78.** Only the first email gets an AI draft — Closed: the user chose "All five emails" (decisions.md, "AI drafts for every follow-up email", 2026-12-31; unit 3.7b-2).
- **88.** Which AI model writes the follow-up drafts — Closed: AI email drafts stay on Claude Opus, approved by the user ("go ahead", docs/done/ai-models.md, 2027-01-01; unit 3.37).
- **89.** Who signs the other four drafts — Closed: Hunza Khan signs every email (unit 3.23; decisions.md, "Fixes from the management demo").
- **95.** No AI drafts for the meeting emails — Closed: the user said "keep all three", then "we can do ai draft after phase 3" (decisions.md, "Track 2 judgement calls kept as built" and "Gap check answers", 2026-12-31); built as unit 3.13.
- **96.** A callback's agreed time stands in for the meeting time — Closed: "keep all three" (decisions.md, "Track 2 judgement calls kept as built", 2026-12-31).
- **100.** An unanswered call during the Meeting booked follow-up leaves it running — Closed: "keep all three" (decisions.md, "Track 2 judgement calls kept as built", 2026-12-31).
- **102.** The meeting link in the morning-of email is never filled in by the CRM — Closed: filled from the calendar meeting since unit 3.13 (known-limits.md, "Fixed since").
- **104.** Meeting booked and Missed meeting set without a note start no follow-up — Closed: every status change starts the follow-up (decisions.md, "A status change without a note starts the follow-up track"; unit 3.7e).
- **121.** Keep both "Emails due" entries, or drop it from the sidebar? — Closed: "take out emails due on the side bar" (decisions.md, "Sidebar: Emails due link removed", 2026-12-31; unit 5.1b).
- **125.** Keep the follow-up template editor, or templates in code only? — Closed: "keep the editor" (decisions.md, "5.2: the follow-up template editor stays", 2026-12-31).
- **133.** Who the meeting invite comes from — Closed: every meeting goes on Hunza's calendar (decisions.md, "Fixes from the management demo", 2027-01-01; unit 3.19).
- **136.** The Meeting booked track's first step still asks for an invite Google already sent — Closed: since Run 3 that step is done by the calendar invite (unit 3.19b; known-limits.md, "Fixed since").
- **138.** Only the person who booked a meeting can move or cancel it — Closed: changed by unit 3.19a (one company calendar); who may change a meeting now is question 277.
- **141.** Live check of Meetings with each person's own calendar (connect your calendar, book, move, cancel) — Closed as written: per-person calendars were replaced by one company calendar (decisions.md, "Fixes from the management demo", 2027-01-01; unit 3.19); a fresh check belongs to that setup.
- **143.** Should a tap on a list on a phone go straight to the record? — Closed: side panel only (decisions.md, "The second walkthrough's R rules win").
- **151.** Last contact shown as a Pakistan-time day — Closed: every time is US Eastern (decisions.md, "The second walkthrough's R rules win"; unit 3.15).
- **168.** "Later and other tasks" still shows Pakistan time — Closed: converted to US Eastern by unit 3.15 (decisions.md, "The second walkthrough's R rules win").
- **172.** Should Instantly campaign replies carry Hunza's name and signature? — Closed for now: Instantly is on the back burner and gets no new work (decisions.md, "Instantly on the back burner", 2026-12-24).
- **174.** Is Hunza "his" or "her"? — Closed: the user writes "his" ("it is on his calendar now", "signed with his name"; decisions.md, "Fixes from the management demo", 2027-01-01).
- **175.** Every screen is 20 pixels too wide on a phone 320 pixels wide — Closed: fixed by unit 3.32 (known-limits.md, "Fixed since").
- **177.** Practice databases that ran an early numbering of the signature change must be reset — Closed: recorded for the developers, "no decision needed" (question text itself).
- **185.** Practice databases that ran an early numbering of the campaigns change must be reset — Closed: recorded for the developers, "no decision needed" (question text itself; production and staging never ran it).
- **190.** Is a permanent delete from Trash wanted? — Closed: soft delete only, nobody deletes permanently from the screen (decisions.md, "Permissions", 2026-12-19).
- **204.** Two changes given the same number in the reschedule unit — Closed: settled by renumbering at the merge (question text itself; roadmap.md, unit 3.21).
- **205.** The build lead's note that 200 to 203 still need answers — Closed: a note only; its questions are 200 to 203 above.
- **206.** Work done in the cloud may already include the latest staging before the merge step — Closed: recorded for information, "no decision needed" (question text itself).
- **215.** Merge briefs should name the done-rules file — Closed: a note from the build lead, "no decision needed" (question text itself).
- **222.** Is do not email on its own a stop for calls? — Closed: no, "Do-not-email does not block calls: sure" (decisions.md, "Phase 2 open questions, answered 2026-12-21").
- **238.** Download CSV includes paused leads — Closed: the user said "both are fine as is" (decisions.md, "Confirmed after 2.3c", 2026-12-20; known-limits.md, "Accepted by the user as built").
- **249.** The Organizations page scrolls sideways by 20 pixels on a phone 320 pixels wide — Closed: fixed by unit 3.32 (known-limits.md, "Fixed since").
- **253.** Should answered incoming calls get "Log outcome", or wait for unit 3.9? — Closed: unit 3.9 landed, and the caller card logs the outcome (roadmap.md, unit 3.9).
- **264.** Which calendar to keep when two accounts are merged — Closed: moot since unit 3.19a (one company calendar, no per-person calendars).
- **280.** Keep Complete on email steps? — Closed: since Run 3, email and invite steps are completed only by sending (unit 3.19b); the confirmation left is question 343.
- **300.** Comment times in Pakistan time or US Eastern — Closed: Eastern (decisions.md, "The second walkthrough's R rules win"; the eastern-times rules).
- **332.** Should default next-step tasks also get 3.26's "No answer / They answered" choices? — Closed: they do since the merge of 3.26 and 3.27 (known-limits.md, "Default next steps (3.27)").
- **341.** "Compose email" or "Write email" — Closed: resolved by unit 3.26, "Write email" everywhere (question text itself).
- **381.** Is an Instantly campaign import wanted, or was JustCall meant? — Closed: JustCall; Instantly gets no new work (decisions.md, "Instantly on the back burner", 2026-12-24).
- **382.** The Help page for Interested tells reps to add a task — Closed: corrected by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **383.** The Help page says Complete counts as "not answered" — Closed: corrected by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **384.** The guide says Google sends the invite while templates say to send it from your own calendar — Closed: since Run 3 the calendar invite does the invite step (unit 3.19b; known-limits.md, "Fixed since"); the unused template left over is question 853.
- **420.** Reporting days in US Eastern instead of Pakistan time — Closed: every time is US Eastern (decisions.md, "The second walkthrough's R rules win").
- **425.** Help index order — Closed: resolved at the merge, "nothing to decide" (question text itself).
- **444.** Layout problems before 3.26 (pages too wide on small phones and some laptops) — Closed: fixed by unit 3.32 (known-limits.md, "Fixed since").
- **461.** A Help page for "when a lead replies" — Closed: the page was added in that unit (question text itself).
- **484.** No Help page names Won — Closed: covered by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464, every unit through batch 5).
- **491.** Won and revenue wiring for goals and contests — Closed: done at the merge, "nothing left to decide" (question text itself).
- **545.** Run 3's features have no Help page — Closed: covered by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464, every unit through batch 5).
- **550.** Four guide pages became wrong after Run 3 — Closed: the Help back-fill corrected 30 pages (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **551.** Units without guide pages; back-fill after phase 3 as one unit? — Closed: the Help back-fill was done as one unit (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **560.** No Help page for incoming calls — Closed: added by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **570.** No Help page for merge and tags — Closed: added by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **581.** No Help for deal value or win chances by status — Closed: covered by the Help back-fill (roadmap.md, unit 3.12, back-fill merged b6e4464).
- **622.** The Goals Help page may misdescribe how JustCall bookings are credited — Closed: the Help back-fill rewrote it to match the built rule (question 852; roadmap.md, unit 3.12, back-fill merged b6e4464); the rule itself is question 423.
- **642.** How the stop-on-reply work was merged — Closed: the build lead's record, "no user decision needed" (question text itself).
- **650.** The layout merge raised no new questions — Closed: "no new questions; 520-522 stand" (question text itself).
- **660.** The review gate didn't run in the full-export cloud run — Closed: the unit was reviewed locally (roadmap.md, unit 6.4, "reviewed locally PASS WITH NOTES").
- **671.** Two database changes of the full export were in one step instead of two — Closed: split at the merge (roadmap.md, unit 6.4).
- **673.** A pull request description said "unreviewed" by mistake — Closed: the build lead corrected it (question text itself).
- **850.** A known-limits row changed during the Help back-fill — Closed: resolved by the build lead at the merge (question text itself).

## Duplicates (37)

- **113.** The past-due notification follows the lead's Due date, not its agreed time — same question as **321** (main, under Decide now).
- **161.** The address asked for with Email requested or Meeting booked is optional — same question as **344** (main, under Confirm as built).
- **216.** Stored "PKT" in old task notes — same question as **210** (main, under Confirm as built).
- **225.** Reassignment moves follow-up steps but not tasks reps added — same question as **10** (main, under Confirm as built).
- **226.** The overdue notification still uses the imported due date — same question as **321** (main, under Decide now).
- **233.** Should Emails due show stopped leads as blocked rows or leave them out (two rules of the second walkthrough disagree)? — same question as **340** (main, under Decide now).
- **237.** Work-state filters still listing stopped leads — same question as **232** (main, under Decide now).
- **250.** A later JustCall disposition that differs from the rep's logged outcome — same question as **256** (main, under Confirm as built).
- **272.** Who may connect the company calendar — same question as **270** (main, under Confirm as built).
- **401.** History on the Team page after a merge shows the kept person's name — same question as **267** (main, under Confirm as built).
- **411.** Add a Won status? (built as unit 4.1b) — same question as **480** (main, under Confirm as built).
- **421.** Deals won read the Won status, pending its confirmation — same question as **480** (main, under Confirm as built).
- **422.** Revenue is the deal values of leads moved to Won this month — same question as **610** (main, under Decide now).
- **430.** Reporting days in US Eastern for Sales Analytics — same question as **420** (main, under Already answered).
- **434.** Won column in Sales Analytics, pending the Won confirmation — same question as **480** (main, under Confirm as built).
- **440.** Which applies: the bell's missing "Add email" and an optional address on Email requested, or the rule that requires it? — same question as **344** (main, under Confirm as built).
- **442.** Should the server refuse a direct Complete on a call step? — same question as **281** (main, under Confirm as built).
- **452.** A rep's hand-add going to another rep through the rotation — same question as **296** (main, under Confirm as built).
- **472.** Forecast's "Won so far" counts only leads still Won now — same question as **610** (main, under Decide now).
- **510.** A default step fell due on New Year's Day — same question as **335** (main, under Confirm as built).
- **580.** Won and the do-not-call flag in Forecast — same question as **481** (main, under Decide now).
- **590.** Won pinned by default — same question as **483** (main, under Confirm as built).
- **591.** Help pages and Won — same question as **484** (main, under Already answered).
- **592.** Won protected from later dispositions — same question as **482** (main, under Confirm as built).
- **593.** Tasks on Won leads — same question as **485** (main, under Confirm as built).
- **600.** A rep's Team totals — same question as **471** (main, under Confirm as built).
- **601.** How Won so far is counted and credited — same question as **610** (main, under Decide now; credit is 477).
- **602.** Past close dates in Forecast — same question as **476** (main, under Confirm as built).
- **603.** The "Someone" chip — same question as **474** (main, under Decide now).
- **604.** Phone-match pauses in Forecast — same question as **475** (main, under Confirm as built).
- **620.** Deals won and revenue count only leads still Won — same question as **610** (main, under Decide now).
- **640.** Should a reply also hold a default next step? — same question as **466** (main, under Decide now).
- **672.** The full export's times in world time (UTC) — same question as **668** (main, under Decide now).
- **760.** "Reply received" events for automatic replies — same question as **689** (main, under Decide now).
- **852.** Who is credited for a JustCall Appointment Booked — same question as **423** (main, under Confirm as built).
- **854.** Should the Meeting booked path check Hunza's calendar for clashes? — same question as **342** (main, under Confirm as built).
- **879.** A workflow rule condition on source — same question as **877** (main, under Decide now).
