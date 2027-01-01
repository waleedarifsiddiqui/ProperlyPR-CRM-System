# Done rules: remaining fixes and workflow tests for a rep's day (units 8.1–8.7)

Pasted by the user on 2027-01-01 (about 9:55 pm PKT) as the complete assignment, saved here word for word. Nothing below was added, softened or reinterpreted by the orchestrator. The seven numbered sections are built as units 8.1 to 8.7 in the order the brief gives (section 1, then section 2, then the rest in order); each section's "Test before moving on" / "Test each branch" checks are that unit's done rules, and the "Working rules" apply to every unit. Tests are **on** for these units (the brief asks for them); the user's earlier "no tests at all" waiver does not apply here.

---

# Claude Code prompt | ProperlyPR CRM remaining fixes and workflow tests

Work in the current ProperlyPR CRM repository as the engineer responsible for a sales rep's daily workflow. Implement the changes, run the tests and report the results. Start with **Today → Mine**, then **the 38 previously called leads with nothing scheduled**. Finish those two workflows before moving to the rest of this brief. Continue autonomously through all locally testable work.

This file contains the full assignment. Use the latest walkthrough as the baseline. Keep the changes focused on the remaining issues below. Some earlier fixes already worked in the browser. Protect those behaviors with targeted checks. Where the walkthrough lacked a suitable live example, reproduce the case in isolation and change code only if the behavior fails.

## Working rules

- Inspect repository instructions, local changes, package manager, test commands, data model, jobs, authorization and browser test helpers. Preserve unrelated edits. Trace the actual queries, mutations and workers before deciding on a cause. Follow existing project conventions.
- Use a disposable local database, fictional organizations, a fixed clock and fake mail, calendar and JustCall adapters. Exercise the actual application in a browser with an ordinary rep, a second rep and an authorized manager or admin. The walkthrough used an admin account, so confirm what ordinary reps can see and change.
- The walkthrough figures below are **fixture expectations**. Derive all product counts from current authorized data. The 38 are a historical sample of leads requiring a decision. Keep live records intact. Build the resolution workflow, test it on the sample and provide a read-only way to identify today's equivalent leads. Scheduling, reassignment, closure and outreach on live records require individual business decisions. Use local test data for writes. Keep deployment and provider traffic outside this task.
- For each section, reproduce the issue first, capture the failing assertion, implement the focused fix and **run its checks immediately**. Use existing tests where they cover a case. Add browser coverage for each rep walkthrough and use service, database and worker assertions for the underlying behavior. Check the persisted result after reload. If a check already passes, record the evidence. Rerun affected scenarios after shared changes.
- Keep permissions, history, existing sales outcomes, contact restrictions, unrelated tasks and outstanding promises intact. Recheck eligibility and authorization on the server at save and dispatch. Retries and simultaneous edits must produce one business outcome. Use current services for time zones, list filters, tasks and provider reconciliation.
- Use America/New_York for the sales day. Freeze the default test clock at **January 1, 2027, 11:50 AM ET**. Override it explicitly for deadline tests. Use actual instants and named zones in the database, browser and scheduler.

## 1. Fix Today first | A rep must see every overdue obligation

**Reproduction.** Today → Mine said "nothing overdue." Lower down, Later and other tasks showed one overdue manual task due December 31 at midnight ET. The notification bell also showed a task. Everyone showed four overdue follow-ups plus a separate overdue manual task. Overview defines overdue steps as sales follow-ups, callbacks and meetings.

**Implement**

- Find how Today computes the header, work sections, manual tasks, notification counts and Mine/Everyone scope. Use shared eligibility, ownership and deadline rules for the summary and its drill-down. Preserve the separate meaning of a notification count that also includes new tasks.
- Show two clearly labeled, clickable counts, e.g. **0 overdue follow-ups · 1 overdue task**. Reserve "Nothing overdue" for both counts being zero. Keep callbacks and meetings separate. Explain each count through its rows, including any work outside the visible page. Deduplicate an obligation mirrored in more than one component by stable task or source identity. Two independent obligations for one lead still count twice.
- Put overdue work and upcoming commitments above team goals. Keep the next urgent item and its action visible at a typical laptop size. Show overdue manual tasks before future work and remove duplicate renderings of the same task within the queue. Keep Overview's follow-up metric consistent with the corresponding Today count.
- Update counts and rows together after a save, scope change, background refresh or deadline crossing. Avoid a transient "nothing overdue" while data is loading or a query has failed.

**Test before moving on**

- **1A — Rep walkthrough.** Seed rep A with one unfinished manual task due Dec 31 at 12:00 AM ET and zero overdue sales obligations. At 1366 × 768 open Today → Mine. Expect 0 overdue follow-ups and 1 overdue task, with the overdue action above team goals. Click the task count, verify its exact ID and due time, refresh, complete it, reload and verify the all-clear state. Repeat with rescheduling into the future.
- **1B — Scope and counts.** Add for rep B one missed callback, one missed meeting, two late emails, one future meeting and four later manual tasks. Give one pending invite and its future meeting to the same organization. With A's original task still open, A sees 0 and 1. The authorized Everyone view sees **4 overdue follow-ups, 1 overdue task, 1 missed or upcoming callback and 2 missed or upcoming meetings**. Check each count against its row IDs. The pending invite counts as overdue once. Overview's team overdue steps link returns four. Test the two individual rep sessions for cross-account leakage.
- **1C — Time and refresh.** Test one second before, at and after a deadline. Only the last is late. Repeat across Eastern midnight on a device in Asia/Karachi. Complete an item in another session, then let Today refresh. Check scope, counts and task rows together. Simulate a failed fetch and confirm the page exposes the failure and a retry.
- **1D — Counting rules.** Render one follow-up in both a task projection and a sales queue. Add an unrelated manual task to the same lead. Expect one sales obligation and one manual task. Close only the sales step and confirm the manual task remains. Test a list larger than one page.

## 2. Turn the 38 unscheduled leads into a list a rep can work

**Reproduction.** Overview → Leads without a next step opened exactly 49 of 62 organizations. Of those, 46 were labeled Review. In the New filter, 45 of 46 were Review and the remaining one had a Day 3 follow-up. Never called returned zero. The separate Review page showed 7,344 items, including 7,334 unmatched calls. The two lists use "Review" for different work.

Build a deterministic local fixture for the 49 rows. Each row has one displayed primary reason in this sample. Preserve additional underlying flags in real data.

| Visible reason | Count | What the rep needs |
|---|---:|---|
| Called before, but nothing is scheduled | 38 | Last attempt and outcome, then choose the next action |
| Overdue step with no open task | 3 | Inspect the original obligation and recover it or resolve the discrepancy |
| No rep owns the lead | 2 | Assign through the authorized owner control |
| An open Review item | 2 | Open the specific blocking item and return to the lead |
| Old agreed time with no open task | 1 | Verify what happened or reschedule |
| Not interested, Nurture, nothing scheduled | 3 | Show the current nurture decision and any applicable policy |

**Implement the 38-lead path first**

1. Add **My leads needing a decision** to Today and an equivalent shareable filter in Organizations. Reuse the existing Overview → No next step link, counts and table. Let a manager choose Everyone, rep and unassigned as allowed. Add a visible reason filter or counted group for **Previously called · Nothing scheduled**. A rep should reach their own subset directly without going through the unmatched-call queue.
2. Show the reason in full, owner, last contact time, last outcome, source of the history, any earlier promise or restriction and one useful action. Use an explicit "Outcome unknown" when the evidence is missing. Show when a record was last attempted separately from when it was assigned. Preserve the original call history even if the current sales status is New.
3. Offer **Schedule follow-up**, **Assign** where authorized and **Close with reason** using the existing outcome rules. If the last outcome is uncertain, offer **Review history**. Let reps choose channel and ET date/time, see the lead's local time where known, and preview what will happen. Schedule only the agreed action. Keep any active email, callback or meeting ahead of generic cold outreach. A prior attempt permanently excludes the record from Never called while that history remains valid.
4. Save the decision, actor, prior state, reason where required, task, due time and owner consistently. Support **Save and next**. Advance once in the original filtered order after success. Keep the draft and record in place on a failed save. A lead leaves the applicable reason only when the decision resolves it. Changing ownership moves work to the right rep and preserves the underlying need to schedule. Give an explanation when the reason changes.
5. For the remaining groups, link to the specific repair. Restore an unambiguous orphaned promise with its original deadline and history. Route conflicts to a human. Preserve existing nurture and stop rules. Distinguish a resolved sales decision from an open data-quality issue. Make the impact on the dashboard counts predictable. Keep any existing historical reporting accessible.
6. Provide a read-only preview using the existing dashboard, saved view or repo reporting tools. Show current totals by reason and owner, with links for authorized users. Treat a genuine zero as valid. Preserve unassigned, restricted and ambiguous records in their appropriate views. Avoid blanket scheduling, bulk dialing, automatic status changes or manufacturing next steps just to clear the list.

**Test before moving on**

- **2A — Rep walkthrough of the 38.** Seed the exact 49 above plus 13 controls with active work or exclusions. Assign 20 of the 38 to A and 18 to B. As manager, click Overview → 49 → Previously called and verify exactly 38 distinct IDs. As A, open the personal list and verify 20. As B, verify 18. Search and sort by last contact. Compare each drill-down with the authorized underlying records, including a previously contacted lead still labeled New. The separate Review queue must remain reachable.
- **2B — Work the list.** As A schedule one eligible follow-up for Jan 2, 11 AM ET and choose Save and next. Expect one open task for A, the next eligible row focused, A's count **20 → 19**, the team reason **38 → 37** and the sample's No next step count **49 → 48**. Reload and confirm the original lead appears in future work, then advance to its due time and confirm Today surfaces it once. Close a second eligible record with a reason through the approved workflow. Check the timeline and queue removal. On a third lead cancel the form and verify zero writes.
- **2C — Ownership and concurrency.** In a fresh fixture transfer one of the 38 from A to B. Expect 19 for each and 38 team-wide. Resolve a previously unassigned lead and verify its next classification. Simulate two reps saving the same action, a double-click and a worker replay. Expect one accepted decision, one task and one advance. On conflict or failure retain the rep's draft and show the current owner and step.
- **2D — Protect promises.** While the decision list is open, create an email request, an agreed callback, a meeting, or a contact stop in a second session, one case at a time. Refresh and try a stale action. Verify the active obligation or restriction wins, the prior action is rejected or reconciled and there are zero competing cold tasks, provider requests or dialer enrollments. Include timeline-only attempts and duplicate JustCall events.
- **2E — Other reasons.** Exercise all five remaining reason groups. Recover one overdue step twice and expect one task with its original deadline. Verify an old agreed time without assuming the meeting happened. Open a specific data issue and return to the original list. Check unassigned work is visible to an authorized manager. Check the three nurture records against repository policy and preserve any deliberate pause. Verify the resulting counts and reason changes.
- **2F — Positive control and scale.** In a separate fixture reproduce the 46 New rows with 45 in Review and one scheduled follow-up. Expect zero eligible first calls. Add one verified, owned, callable, never-attempted control and expect exactly one. Seed enough review records for multiple pages, resolve the last on a page, then resolve the last in the list. Check focus, counts and the empty state. A rep must be able to finish this workflow without searching through unrelated unmatched calls.

## 3. Give blocked emails one accurate explanation and action

**Reproduction.** A missed-meeting email due at 5:27 AM ET showed an unconfirmed published address on Today. Sales inbox and the lead showed Email allowed = No. The task instructed the rep to use Write email while its visible controls offered Call, Edit, Delete and Reschedule. A different pending invite lacked a working address and correctly offered Add email.

**Implement.** Derive the blocker and allowed actions once using the existing server-side permission checks. Apply them to Today, Sales inbox → Emails due, lead panel, tasks and Meetings where applicable. Show the strongest applicable restriction first. Show a missing or unconfirmed address and sender or calendar issues as additional blockers. Explain who can resolve them and link to the authorized correction. Honor contact stops and existing permission policy. Adding an address never grants permission. Use Compose for an eligible request, Prepare invite for an eligible meeting, and Verify outcome or Reschedule once its time has passed. Keep owner and deadline while blocked. Replace instructions pointing at unavailable controls. Require actual send evidence for sent credit.

**Test each branch**

- **3A — Rep walkthrough.** Create a missed-meeting follow-up due at 5:27 AM with a published-only address and Email allowed = No. Compare Today, Sales inbox, panel and task after reload. Each must lead with the permission block and present the same allowed resolution. Try promoting an address in the test environment. The permission stays No. Assert zero outbound requests and zero sent credit.
- **3B — Two repair paths.** Seed a normal request and a future invite, both permitted and missing a working email. Repair each. Expect the right draft or slot, owner and original deadline. Saving a draft leaves the task open. Simulate failure and retry, then replay confirmation. Expect one successful delivery per obligation and one completion each.
- **3C — Stale tab.** Revoke permission between draft and dispatch. Check the UI, direct service path and queued retry. Expect zero sends after the restriction. Repeat with an all-channel stop and ensure recovery cannot call or email. Check a missing sender and an unknown permission separately. Use an eligible control to verify the allowed path.

## 4. Match meeting labels, deadlines and recovery to calendar reality

**Reproduction.** A 3:30 PM slot showed Meeting booked in Organizations, a pending invitation in Meetings and a disconnected company calendar on the record. It also lacked a working email. A past 2:35 PM meeting correctly offered Verify outcome and Reschedule in Meetings. Today still offered generic call outcomes. The historical invite policy deadline was 2:45 PM. The effective deadline on a fresh booking needs verification.

**Implement.** Keep existing sales status and reporting semantics intact where necessary. Render **Time agreed · Invite pending**, **Confirmed**, **Needs verification** or **Missed invitation** consistently on Today, Organizations, Interested Leads, Meetings, inbox and the lead panel. Separate the appointment time, invite due time, calendar confirmation and attendance outcome. Show all current blockers together. Offer the rep an address repair and authorized calendar handoff when applicable. Surface the configured host, preserving booking credit. On Today show Verify outcome and Reschedule for expired unconfirmed meetings. Label the scope of a personal calendar shown beside team commitments.

For a fresh agreement use the earlier of the normal 15-minute invite deadline and the start. Preserve the policy deadline in history. At or after start prevent stale invitations and obsolete reminders. Reconcile uncertain provider results before retrying a write. Confirm a booking only from evidence tied to the correct meeting and slot.

**Test each branch**

- **4A — Rep walkthrough.** Create a 3:30 PM ET appointment with no working email and a disconnected calendar. Check the same pending slot and both blockers across views. Add a permitted address. Calendar repair remains visible. Reconnect the fake calendar and confirm the booking. Expect one event, one invite, the configured host, preserved rep credit and consistent confirmed status after reload.
- **4B — Five-minute notice.** Log at 2:30 PM for 2:35 PM. Expect immediate action, effective due **2:35 PM**, policy due **2:45 PM** and zero retroactive reminders. In separate runs dispatch at 2:34 PM, exactly 2:35 PM and 2:36 PM. Only the first can send. At 3:27 PM check Today and Meetings for the two missed-invite runs. Verify outcome and Reschedule must be available with no stale send or automatic no-show. Preserve historical policy entries.
- **4C — Recovery and retry.** Test a future agreement with a normal 15-minute deadline. Simulate a provider write followed by a timeout, retry and duplicate confirmation. Expect one event and one invitation. If the result remains uncertain, show Needs verification. Reschedule once and verify prior reminders retire. Verify the missed-invite action records an outcome once and keeps unrelated follow-ups intact.

## 5. Verify the outstanding email-reset case and fix any failure

The last walkthrough had zero Email requested rows. Verify this with synthetic data before treating it as resolved. Trace how an outcome, a change back to New and reassignment affect open requests. Preserve the original promise through normal corrections and ownership changes. Use the actual open promise for warm-list membership, inbox, Today, the record and cold eligibility. Resolve genuine historical ambiguity through review.

- **5A — Rep walkthrough.** Seed a stale Dec 4 cold call, an email request started Dec 31 at 1:38 PM ET due 1:53 PM, and a missing address. At 2:15 PM change the lead to New and transfer A to B. At 3:29 PM, expect one blocked email for B, **96 minutes late**, in Today, Sales inbox, Organizations and Interested Leads. Check the panel and task after a hard refresh. A's queue loses it and no cold call is offered.
- **5B — Event order.** Run status edit alone, transfer alone, both orders and repeated outcomes for the same interaction. Replay the scheduler twice. Expect one request with its original deadline and current owner. An unrelated manual task survives. A separate genuine request can still be recorded.
- **5C — Cancellation.** Where cancellation is supported, enforce permission and reason, retain prior lateness and record actor and timestamp. Replay the original event. The canceled request stays closed and earns zero sent credit.

## 6. Verify suppression beyond the visible stopped state

The five stopped records in the walkthrough displayed no active work. A stopped lead marked Not interested correctly showed the old 90-day nurture instruction as history. Verify provider handoff and queued work in isolation. Correct any failing path using the existing restriction scope.

- **6A — Rep walkthrough.** Seed a stopped record with an old nurture instruction and a later Not interested status. Search, open it, reassign and refresh. Expect Contact stopped, history only, no callable row or active nurture task. Check Today, first calls, email work and the new decision list.
- **6B — Dispatch and re-entry.** Queue outreach before applying an all-channel stop. Retry the workers, reimport a matching restricted destination, try bulk enrollment and simulate failed JustCall suppression sync. Expect zero outbound contacts or new enrollments, a visible sync issue and preserved blocking. Use fake provider request logs to distinguish suppression updates from outreach.
- **6C — Scope control.** Verify a call-only stop, an all-channel stop and an eligible control separately. Check that the server enforces the actual channel scope, a normal status edit cannot remove a stop and allowed work still succeeds for the control.

## 7. Verify the remaining return-to-results path

The drawer already preserved filtered order, scroll at row 48 and page two through refresh. Locate any current full-record route or equivalent detail navigation. If only a drawer exists, verify that route and document what replaced the historic link. Keep the working navigation model. Repair lost context on supported entry points.

- **7A — Rep walkthrough.** Use 62 leads, 46 New. Apply New, sort, scroll to a known lead and open the deepest available record view. Use the app's return control. Expect 46 results, original filter, scroll and focus. A deliberate All organizations reset should show 62 from the top. Repeat from Interested Leads and from the new decision list.
- **7B — Refresh and browser history.** Open row 48 and close it. Open row 2 on page two, reload and close. Repeat with Back and Forward, an owner filter and a saved view. Verify the same authorized row, order, page and selection without a history loop.
- **7C — Changed membership.** Resolve a lead so it leaves the current filter. Return and confirm the count drops once, stale selection clears and focus moves to the next valid row or nearest previous row. Test a removed last row, an empty result and a direct URL with no return context.

## Final verification and report

Run the seven rep walkthroughs again on the final build and run all 25 named checks together. Run the repository's applicable lint, type checks, build, database, worker and browser suites. Correct regressions and rerun the affected checks. Exercise a fresh database and representative existing data if storage changes.

Provide a short report with the following evidence.

1. For each section give the verified cause, change, affected files and before/after rep behavior. Mark any case that passed before changes.
2. For each named check give the actual test name, exact rerun command, expected and observed result, pass/fail/blocked/unrun status and evidence path where available. Distinguish local provider fakes from verified sandbox behavior. Report any existing unrelated suite failures.
3. Show the summary counts and corresponding row IDs for each scope using fictional data. Include the 49-row breakdown and the 38 → 37 → 36 decision walkthrough. Demonstrate that only an explicit scheduling or closing decision changes those two rows. Provide the in-app route or saved filter a manager can use to inspect the current unscheduled cohort.
4. Give any necessary migration or rollback instructions and identify unresolved dependencies. Keep the report free of live lead details. If a provider sandbox is unavailable, finish the local implementation and list the precise outstanding verification.

Start now by reproducing **1A** in the browser. Then implement the Today fix, run 1A–1D and immediately continue to the 38-lead workflow in section 2. Complete the remaining sections in order.
