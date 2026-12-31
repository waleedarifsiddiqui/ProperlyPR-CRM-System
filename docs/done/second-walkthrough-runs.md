# Done rules: the second walkthrough, as five runs (R01–R10, H0, S-A)

Supplied by the user on 2027-01-01 (pasted into the orchestrator's chat; written from a second walkthrough of production by management). The user: **"pick the new R numbered rules over the old ones"**. So where anything below differs from an earlier file in `docs/done/`, this file governs; each affected file carries a note saying so. The text below is verbatim as supplied, except the "Decisions the prompt treats as settled" checklist, which the orchestrator filled in from the user's choice (every item resolved the R way). Only the user changes this file.

## Decisions the prompt treats as settled (all yes, 2027-01-01)

- [x] Due today includes work that is already late, so a late callback shows under both Due today and Overdue (R02).
- [x] For a short-notice meeting, the invite deadline is the meeting start, not 15 minutes after booking (R04).
- [x] A status reset to New keeps an open email request alive (R01).
- [x] A published email is never used until a rep confirms it (R05).
- [x] Hunza is the host of every meeting; the rep who booked it gets the credit (R04).
- [x] The side panel is the only way to open a lead from a list, and the full record page stays for direct links only (R10).

One thing to check in the repository first. Whether Today, Organizations and Interested Leads read from one shared query or three separate ones. This decides how large Run 2 is.

## Shared instructions

Paste this at the start of every run.

You are working in the ProperlyPR CRM repository. Implement and verify only the cases named in this run. Do not start the wider backlog, redesign the CRM or repeat work that already passes its checks. Keep the case and check IDs stable in test names and in the report.

How to work
1. Read the repository instructions and inspect the working tree. Preserve unrelated edits. Find the existing app, test runner, browser tests, seed helpers, authorization rules, job scheduler and integrations used by these workflows. Use the project's own commands and conventions.
2. For each case, trace the affected screen to its query, stored records and any worker that can change the result. The walkthrough used a signed-in administrator and established visible behavior only. Check a normal rep account first, and a second rep or manager where needed. Verify causes in code. Events in the same minute do not prove which one caused a reset.
3. Work locally against disposable data: fictional leads, isolated accounts, a controllable clock and fake email, calendar and JustCall adapters that record requests. Block real outbound traffic. Do not change live CRM data, call, send, book, enroll real contacts, push or deploy.
4. Test each fix immediately. Reproduce the failure with a focused automated test, make the smallest coherent change, then run that case's checks before moving on. The first check of each case is a browser test through the real application. If a case is already correct, prove it with a test and change nothing.
5. Verify what survives a hard refresh and a worker run. Where relevant, assert the task ID, owner, deadline, history, queue membership and number of provider writes attempted. When a shared rule changes, rerun earlier affected checks.
6. Keep fixtures isolated per case. Use Thursday, December 31, 2026 in America/New_York unless a check gives another date. Freeze server, browser and worker time together. Keep old sales steps visible in history and resolve only the conflicting active step.

Rules that apply to every case
- One source for what is next. A lead's next step, due time, owner and list membership come from its open obligation: an email request, a callback, a meeting or a contact restriction. The stored cold step is history once an obligation exists. This lives in one place that every list and panel reads from. Do not patch individual screens.
- Do not build missing capabilities. If a check depends on something the app does not have (permission levels, a release path, suppression sync, provider reconciliation), do not build it. Report the check as blocked and say what is missing.
- Eastern time on screen. Every time shown to a rep is US Eastern. The device's time zone never changes what a list contains.
- Nurture stays for ordinary Not interested leads. A Not interested lead with no contact stop goes to nurture with a check-in every 90 days. Only a contact stop removes it.

Stop and report
When this run's cases pass, run its checks together with the repository's build, type check, lint and regression suites. Then stop. Do not start another run. Report:
- One row per case: verified cause or remaining uncertainty, files changed, behavior before and after.
- One result per check ID: test name, command, observed result, and whether it passed, failed, was blocked or was not run. Mark checks that already passed before any change.
- Commands to seed the fixtures and rerun each case.
- Any migration, rollback or data-review step these cases need. Do not repair production data.

## Run 0: test harness

No product behavior changes in this run. Find out what the repository already has for testing these workflows, and add only what is missing:
- A clock that server, browser and worker tests can freeze and advance together.
- Fake email, calendar and JustCall adapters that record every request and can be told to fail or time out.
- Seed helpers that create isolated reps, a manager and fictional leads per test.
- A guard that fails any test attempting real outbound traffic.

H0-A. One browser test signs in as a seeded rep, opens Today at a frozen December 31, 2026, 3:29 PM ET, and passes with the browser set to Asia/Karachi and again set to America/New_York.
H0-B. One worker test runs a queued fake email and a queued fake dial, and asserts the recorded request count on each fake adapter.
H0-C. One answer, from the code, to this question: do Today, Organizations and Interested Leads read from one shared query or from separate ones? Name the files.

Stop and report. If all of this already exists, say so, list where it lives, and change nothing.

## Run 1: who can be contacted (R06, R03)

Work in this order: R06, then R03.

### R06 · A stopped contact still appears ready for follow-up

Observed. A record kept its never-contact warning after moving to Not interested. It had no active tasks and no running follow-up, yet it still suggested "Nurture in 90 days", showed a Follow-up label and offered another Mark do not call action. A restricted lead also appeared under Available. No actual call or provider bypass was observed.

Implement. Treat the stored restriction as authoritative for current actions, list membership and dispatch. On a stop, show Contact stopped with the reason the viewer can access. Move the old nurture suggestion to history. Replace duplicate stop controls with the current restriction state. Keep authorized lookup working. A status edit must never clear a stop. The nurture suggestion is a defect only because this lead is stopped; leave nurture in place for Not interested leads with no stop. If the app already distinguishes call-only from all-channel stops, preserve that; do not add the distinction.

- R06-A · Rep walkthrough. Seed a contact stop, an old nurture instruction and zero active tasks. As a rep, change the status to Not interested. Open the record through Do Not Call, search and the side panel. Refresh. Expect one clear stopped state, the original restriction intact, no active nurture action, no duplicate stop button and no appearance in callable work. In the same test, a second Not interested lead with no stop still shows its 90-day nurture.
- R06-B · Stale work. Queue a fake dial and a nurture message before applying the stop. Run each worker twice after the stop. Assert zero outbound attempts, no rescheduled outreach and a recorded suppression decision.
- R06-C · Re-entry. Reassign, restore and reimport the same restricted identity using the app's supported paths. Include a second record with the same normalized blocked number. Check a saved list, bulk enrollment and any dialer export that exist. The blocked destination stays excluded. An authorized historical lookup still works.
- R06-D · No lift by edit. Verify a rep cannot lift a stop through a normal edit. If the app has call-only and all-channel stops, compare them: neither can be called, the broader one also prevents email. If an authorized release path exists, test that it records actor, reason and time, and that no old campaign restarts.

### R03 · Available and New mix first calls with unsafe or unrelated work

Observed. All ten Available rows had owners. Only two showed First call. One of those had a stale agreement, an overdue step and no active task. Another lead in New had an empty Calls section while its timeline recorded No answer, Voicemail and Not connected before a reset to New.

Implement. Separate ownership from readiness. A lead is a first call only if it has no recorded attempt, a usable phone number, no contact stop, no open obligation and an owner. Count attempts from the timeline and from synced calls without counting one interaction twice. An empty sync result does not prove zero attempts. Give the rep a reliable first-call filter in the existing list. Explain exclusions in the review view. Keep stopped contacts out of every actionable queue.

- R03-A · Rep walkthrough. Seed ten owned leads carrying the Available label: two First call suggestions, one Cold call 3, three Send case studies, one Answer pricing questions, two contact repairs and one contact stop. Give the first candidate a clean history and a usable number. Give the second an unexplained old agreement and a nine-day-overdue step with no open task. Open the first-call filter. Expect exactly one eligible row. The second candidate is in review. Check the other eight against their work types. Refresh and repeat.
- R03-B · Timeline conflict. Seed a record with the three prior outcomes above, reset it to New and leave synced Calls empty. It never enters first calls. Deliver a delayed duplicate call event. No duplicate attempt appears and the prior outcomes stay visible.
- R03-C · Ownership. Transfer the verified candidate from rep A to rep B. Reopen both first-call lists. Expect zero copies for A and one for B. A status change alone cannot make an attempted lead fresh.
- R03-D · Stale selection. Select the eligible row, then add an email promise or a stop in a second session before enrollment. The server skips the row, explains why and makes zero dialer enrollment requests for it. Repeat with an eligible control to prove valid work still passes.

Stop and report.

## Run 2: one source for what is next (shared rule, R01, R02)

R01 and R02 are two views of one defect: an open obligation says one thing and the stored cold step says another. Implement the shared rule first, in one place. Then use R01 and R02 as its checks. Rerun R03-A afterwards.

### Shared rule

Build or extend a single function or query that returns, for a lead, its current obligation: type, task ID, due time, owner and state. Today, Organizations, Interested Leads, the Work panel, Tasks and Sales inbox all read next step, due time, owner and membership from it. When an obligation is open, the stored cold step is shown in history only. If Run 0 found separate queries per screen, replace their next-step and due logic with calls to this one; do not copy the rule into each.

- S-A · Agreement. Seed one lead with an open email request and a stale December 4 cold step. Read its next step, due time and owner from every screen listed above. All six agree, and none shows the cold step as active.

### R01 · A promised email disappears from warm work after a status reset

Observed. The timeline showed Email requested at 1:37 PM, a further outcome and follow-up start at 1:38 PM, a 1:53 PM deadline, then New and an assignment at 2:15 PM. Sales inbox still demanded the email. Work recommended Cold call 2 from December 4. Interested Leads omitted the lead. The address was missing.

Implement. An open email request survives status corrections and reassignment. Show Add email with the original deadline and the responsible rep. Keep the obsolete cold step in history. A repeated outcome for the same interaction does not extend the timer. When a change conflicts with an open request, keep the request. Send ambiguous legacy cases to review; do not invent a cancellation or a completed send.

- R01-A · Rep walkthrough. Seed a December 4 cold step, no working address, a 1:37 PM status entry and an existing request started at 1:38 PM with its stored 1:53 PM deadline. At 2:15 PM set New and reassign A to B. At 3:29 PM sign in as B. Check Today, Organizations, Interested Leads, Work, Tasks and Sales inbox. Refresh. Expect the same open request, 1:53 PM ET, 96 minutes late, B as owner and an address-repair action. No active Cold call 2 and no cold enrollment. A's queue no longer holds it.
- R01-B · Duplicate outcome. On a fresh lead create a request at 1:37 PM, replay the same interaction at 1:38 PM and again after reassignment. Expect one open promise due 1:52 PM, one reminder sequence and no rollback of ownership. A distinct later request stays distinguishable.
- R01-C · Isolate the trigger. Repeat with only a status correction, only reassignment, then both in each order. Run the scheduler twice. Each path keeps the promise and deadline, prevents competing cold work and leaves an unrelated manual task untouched. Record which path failed before the patch.

### R02 · Due today misses callbacks and Today counts a meeting as a call

Observed. At 3:29 PM ET, Today showed a 2:31 PM callback 58 minutes late. Organizations showed the agreed time beside Cold call 2. Interested Leads used December 4 and said 27 days overdue. Due today returned zero in both lists. The Today header called one callback and one meeting "two calls".

Implement. Row labels, counts, queries and drill-downs all use the shared rule. Due today is open work due during the Eastern sales day, including work already late. Overdue is an open deadline strictly before now. A task can match both and is counted once in a combined queue. Label appointment times separately from invitation deadlines. Count callbacks and meetings separately in the header.

- R02-A · Rep walkthrough. Set the browser to Asia/Karachi and freeze time at December 31, 3:29 PM ET (January 1, 1:29 AM in Pakistan). Seed one callback due at 2:31 PM ET with a stale December 4 cold step. From Today open the callback, then filter Organizations and Interested Leads by Due today and by Overdue. All four filtered lists contain the callback exactly once, with the same task ID, owner and 2:31 PM ET · 58 minutes late. Check the panel. Repeat after reload and with an Eastern browser.
- R02-B · Exact membership. Five open obligations on five warm leads: A is the callback above, B an email due today at 4 PM, C an email due yesterday, D an invite due today at 2 PM for a meeting tomorrow, E a callback due tomorrow. Expect Due today = A, B, D and Overdue = A, C, D in both lists. Their union has four leads. D's appointment stays tomorrow. Check sorting, count drill-down and search. Complete A; both counts drop by one.
- R02-C · Header and scope. Give rep A one callback and one meeting on the same sales day, and rep B a separate callback. A's Mine header says 1 callback · 1 meeting. The Everyone view says 2 callbacks · 1 meeting. Open each count and compare row IDs. A meeting never triggers the callback action.
- R02-D · Boundary. Check one second before, exactly at and one second after the callback deadline. Only the last is overdue. Advance through Eastern midnight: an unresolved previous-day callback leaves Due today and stays Overdue. The device's calendar date never changes membership.

Stop and report.

## Run 3: invites and blocked emails (R04, R05)

Work in this order: R04, then R05. Both use the shared rule from Run 2.

### R04 · An invitation becomes due after the meeting starts

Observed. An agreement at 2:30 PM for a 2:35 PM start produced a 2:45 PM invite deadline. Prior-day and morning reminders were already obsolete. At 3:27 PM the panel asked for an outcome while the overdue invite was still active. A separate future agreement was missing from Meetings.

Implement. Keep the original 15-minute policy deadline in history. Set the effective deadline to the earlier of that deadline and the meeting start. For short notice, show Invite now or the actual blocker. Skip reminders whose time has passed. Show agreed slots in Meetings with their pending or confirmed state. At or after the start, block stale sends and offer Verify outcome or Reschedule. Keep the missed invitation in history. Do not infer a no-show. The host of every meeting is Hunza; the rep who booked it keeps the booking credit.

- R04-A · Rep walkthrough. At 2:30 PM agree to a 2:35 PM meeting with no working email. Open Work, Tasks and Meetings. Expect a pending slot, Add email, an effective deadline of 2:35 PM and the policy deadline of 2:45 PM in history. No elapsed reminders are queued. Advance to 3:27 PM and reload. Expect an outcome action, a recorded missed invitation, no live send action and no automatic no-show.
- R04-B · Race at start. Resolve the address at 2:33 PM and confirm the invite at 2:34 PM. Expect one calendar event on the host's calendar and one invitation for the intended slot. In a separate run delay dispatch until 2:35 PM or later. The worker rechecks the start time, makes zero stale sends and shows the recovery action.
- R04-C · Future control. Agree at 2:30 PM to a meeting tomorrow. Expect a 2:45 PM invite deadline today. Check that the pending slot shows under the rep's view and the Everyone view. Confirm with the fake calendar, then reschedule. Expect a single current slot, Hunza as host, the rep credited, and no active reminders for the previous slot.

### R05 · Four blocked inbox rows need two distinct recovery paths

Observed. All four Emails due rows lacked a working address. Two were email requests and two were meeting invitations. One record had a published address with unknown email eligibility. Generic Call and Complete controls could hide what the rep owed.

Implement. Each row shows the promise type, blocker, owner, original due time and next valid action. After the address is added, resume Compose email for a request or Prepare invite for a meeting. A published address is offered to the rep, pre-filled, and used only once the rep confirms it. Recheck the contact stop and the meeting time before dispatch. The timer keeps running while blocked. Only a confirmed matching action counts as sent. The outcome form for Email requested and Meeting booked asks for the email at the moment the rep logs it, so new promises do not start blocked.

- R05-A · Rep walkthrough. Seed two overdue email requests and two overdue invitations for meetings that have not started. All four lack a working email; one has a published address. Open Sales inbox, Emails due, and compare Today. Expect four blocked, two requests, two invites, each with owner, due time and a specific repair action. No generic completion records a send. Refresh and verify zero provider requests.
- R05-B · Recover each type. Add a confirmed address to one request and one invitation. The correct draft or meeting slot opens with the original clock. Save drafts; all four promises stay open. Send both through the fakes. Expect one email and one invitation, two matching completions, original lateness kept and two rows still blocked. Reload and replay confirmations; counts do not change.
- R05-C · Blockers. Exercise missing address, published-only address and contact stop separately. Each shows an accurate explanation and an allowed next step, with zero outbound attempts while blocked. A stopped lead cannot be called through recovery. A recovery call cannot close the email promise. If the app has sender-access or email-eligibility checks, cover them too; do not add them.
- R05-D · Failure and expiry. Fail an allowed email send and retry successfully. Expect the original deadline, one failure entry, one successful send and one completion. Separately, repair an invite after its meeting starts. The action is Verify outcome or Reschedule, with no stale invite sent, as in R04.
- R05-E · Capture at logging. As a rep, log Email requested on a lead with a published address and no working email. The form asks for the email, pre-filled, before saving. After saving, the promise is open and not blocked.

Stop and report.

## Run 4: the rep's everyday flow (R08, R09, R10)

These three were seen on the first walkthrough and are hit on every call. R10 replaces the earlier R07.

### R08 · Logging an outcome asks for the status twice

Observed. The Status block has a status dropdown. "Change status with a note" then opens a second "New status" dropdown beneath it, with a note box and "Save status and note". The list has 14 statuses, including "Requested more info" beside "Email requested".

Implement. Replace the two-step control with one row of outcome buttons on the lead: No answer, Voicemail, Email requested, Callback requested, Meeting booked, Not interested, Do not call. One click saves the outcome; the note is optional and can be added in the same control. Callback requested asks for a time. Meeting booked asks for date, time and email. Email requested asks for the email. Remove "Requested more info" as a choice and map existing records to Email requested in a reviewed migration. Keep the remaining statuses available under "More".

- R08-A · Rep walkthrough. As a rep, open a lead in the side panel and log No answer. Expect one click, one status change in the timeline, one follow-up started and no second status prompt. Refresh.
- R08-B · Outcomes that need details. Log Callback requested for 2:30 PM. The saved callback reads 2:30 PM ET on the panel, Today and Organizations, with the browser in Asia/Karachi and in America/New_York.
- R08-C · No double entry. Click the same outcome twice quickly. Expect one timeline entry and one follow-up.

### R09 · Today is not a rep's call list

Observed. Signed in as one user, Today listed 50 overdue follow-ups that all belonged to another rep, in one flat list. The Mine and Everyone switch applied to tasks only. Rows had no phone number or Call button. A 2:31 PM callback and a 2:35 PM meeting were still shown as normal at 3:56 PM ET. Task times were in Pakistan time while agreed times were in Eastern.

Implement. Today defaults to the signed-in rep's own work, read from the shared rule, in this order: missed agreed times, upcoming agreed times, emails to send, follow-up calls, first calls. Each row shows the organization, contact, phone, what is owed and its Eastern due time, with Call and the R08 outcome buttons. Managers and admins get an Everyone view of the same list. Move "Changed today" off the rep's Today.

- R09-A · Rep walkthrough. Seed rep A with one missed callback, one upcoming callback, one email to send, two follow-up calls and three first calls. Seed rep B with five overdue follow-ups. Sign in as A at 3:29 PM ET. Expect eight rows in the order above, none of B's, each with a phone number and a Call button. Refresh.
- R09-B · Work from the row. Log No answer from a follow-up row without opening the record. The row leaves the list and the next row is focused.
- R09-C · Scope. As a manager, switch to Everyone. Expect A's eight and B's five, each labelled with its owner. As rep A, the Everyone view is unavailable or shows only what A may see under existing permissions.

### R10 · Opening a lead loses the rep's place

Observed. Organizations showed 48 New leads out of 62. Opening "Full record" and choosing "All organizations" returned to all 62 at the top. Closing the side panel kept the position. On the full record, the phone number and Call button sat below Status, Work, Follow-up and Tasks.

Implement. From any list, a lead opens in the side panel only; remove the "Full record" link from list rows. Add Previous and Next buttons to the panel that follow the list's current filter, search and sort. Pin the organization, contact, phone, Call, Email and the R08 outcome buttons to the top of the panel. Keep the full record URL working for direct links, with a link back to Organizations. Leave browser Back behavior as it is.

- R10-A · Rep walkthrough. Seed 62 organizations with 48 New. Filter by New, open the 20th row, press Next five times, then close the panel. The list still shows the same 48 with the same sort, scrolled to the 25th row. Phone and Call were visible without scrolling on every lead.
- R10-B · Changed results. Log an outcome that takes the open lead out of the filter. The panel moves to the next remaining lead, the list shows 47 and the removed row is gone.
- R10-C · Direct link. Open a full record URL directly. The page loads, and its back link goes to Organizations page one with no stale filter.

Stop and report.

## Deferred to a later round

These need capabilities that are features in their own right. They are left out of the runs above.

| Item | What it would add |
|---|---|
| R01-D, intentional cancellation | Cancelling an open promise with permission levels and a required reason |
| R04-D, uncertain provider result | Reconciling a calendar write after a timeout, and a "pending verification" state |
| R06-B, suppression sync failure | A visible sync-failure state for an external suppression list |
| R07, Back to results | Restoring filter, sort, page, selection, scroll and focus when returning from the full record page; replaced by R10 |

Also outside these runs: 7,334 JustCall calls sit in Review with no matching lead. That is a data import and user set-up job, not a code fix in this prompt.

## How these runs are built here (orchestrator's wording)

**Run 0 is not run** (the user, 2027-01-01: "dont start run 0 since we have our own system"): the runs use the repository's existing harness (embedded PGlite, the fakes for Gmail, JustCall, Anthropic and Google Calendar, the e2e fixtures route, Playwright's clock where a check needs a fixed time). A check that cannot be run as written with that harness is reported as blocked with the reason, not built around. H0-C's answer, from the first walkthrough: separate queries (Today's "Due today"/"Overdue follow-ups" read the imported due date in `src/server/leads.ts`, Your tasks read the engine's steps, the lists use `src/lib/lead-query.ts`), so Run 2 is the full-size version. Each run is one unit for one worker, with the project's review gate added to the report (a fresh `review-gate` agent reviews the run's diff; its verdict line is quoted). Run 0 is unit 3.29; Run 4 is 3.14 + 3.16 + the control of 3.7e; Run 2 is 3.20 (with R03 from Run 1); Run 1's R06 is unit 3.30; Run 3 is 3.19 + the R05 parts of 3.26. Order: Run 0 → Run 4 → Run 2 → Run 1 → Run 3. Glossary for workers: "Work panel" = the lead's work/next-step fields; "Available" and "First call" = imported work-tab text; "Interested Leads" = the Interested list; "Sales inbox" = Sales inbox → Emails due; "side panel" = the slide-over; "contact stop" = do not call / do not email; "manager" = admin.
