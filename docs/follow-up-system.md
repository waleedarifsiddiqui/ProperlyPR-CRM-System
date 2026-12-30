# ProperlyPR sales follow-up system (source material)

Given by the user on 2026-12-30 with the instruction: "start working on the sales dialer immediately as well as replies in the crm make that the next priority. and then start building the follow up system". The diagram is `docs/follow-up-system.png` (the user's, titled "ProperlyPR sales follow-up system"). The notes below are the user's meeting notes, verbatim. Done rules for the build live in `docs/done/follow-up-*.md`; this file is the source they are drawn from, not a rules file.

## The diagram, in words (orchestrator's transcription of `follow-up-system.png`)

Main path: Cold call → (no yes yet) Follow-up → (yes) Meeting booked → (shows up) Discovery call [Hunza] → (interested) Proposal [Hunza] → (signed) Won. Who does it: Sales rep; Hunza; Automatic; Track ends.

1. After a cold call
- No answer or voicemail: Day 1 Call → Day 3 Call, new time of day → Day 6 Call, new time of day → Weekly, 3 weeks: Voice drop [Automatic] → Then: Close.
- Callback requested: On the call: Agree exact time → Day 1, agreed time: Call → Day 3: Call again → Day 6: Final call → Then: Move to nurture.
- Asked for an email: On the call: Confirm address → Within 15 min: Send email → Day 3: Call back → Right after, if missed: Email again → Day 5: Final call → Then: Move to nurture.
- Other outcomes: Bad timing: Move to nurture. Gatekeeper: Ask who decides and best time, then call back. Wrong number: Find the right one, or close. Not interested: Nurture, first check-in after 90 days.

2. When they say yes
- Meeting booked: Same call: Book the meeting → Within 15 min: Invite and email → Day before: Email to confirm → Morning of: Call, then email the link → Meeting: Discovery call [Hunza] → If interested: Send proposal. If not ready, nurture [Hunza].
- Missed the meeting: After 5 min: Call → After 15 min: Email new times → Next day: Call → Day 3: Email → Day 7: Final call → Then: Move to nurture.

3. After the proposal
- Proposal sent: Day 1 Call → Day 3 Call → Day 5 Email → Day 8 Call → Day 12 Final call → Then: Won, or move to nurture.

4. Talked to us, but not ready yet
- Nurture: After 30 days: Call and email → After 60 days: Call and email → Then every 90 days: Call and email → Until: They say yes, or ask us to stop.

Rules for every lead: One owner (every lead has one accountable salesperson). Next action (every open lead has a dated next step). Same-day logging (record contact attempts, outcomes and why a proposal was lost). A yes stops everything else (once they agree to meet, other follow-ups end). The prospect picks the time (the rep makes the call; Hunza is the backup, any time of day). Count Monday to Saturday (Day 1 is the day the track starts; skip Sundays). Stop when asked (if they ask not to be contacted, stop right away). Stay within US rules (respect opt-outs; Hunza makes sure voice drops follow the law).

## The user's meeting notes (verbatim)

Notes
CRM Follow-Up System
• Follow-up sequence defined as core CRM build (02:34)
  • Every outbound call treated as cold call
  • CRM expected to track each lead until conversion, opt-out, or nurture
  • Existing problem: sales moves to new leads and leaves unanswered or partially engaged leads behind
• No-answer sequence standardized around day one, three, and six (05:23)
  • Sales marks initial outcome as no answer or voicemail
  • CRM creates follow-up list for day three
  • Second missed contact triggers day-six follow-up
  • Three unsuccessful calls can move lead to closed for now
• Callback sequence tied to agreed call time (06:58)
  • Sales records requested callback time in CRM
  • CRM reminder surfaces lead at specified time, such as Friday at 2:00pm
  • If callback fails, sales follows up on day three and day six
  • Failed callback sequence moves lead to nurture rather than closure
• Conversion exits follow-up sequence (09:15)
  • Meeting booking, do-not-call request, or decision to work together stops repetitive follow-up
  • Leads requesting only a proposal should first be directed toward a meeting
  • Proposal work remains manual for now
Automation Requirements
• Day-based reminders identified as essential automation (25:49)
  • CRM must remember day-three and day-six follow-ups
  • Sales should receive actionable lists and reminders instead of relying on memory
  • Day-one-to-day-three lead progression expected to run automatically
• AI email drafting limited to explicit email requests (07:59)
  • JustCall transcript used as source material
  • AI drafts email only when call status indicates requested email
  • Sales reviews and sends draft; no automatic sending
  • Target turnaround stated as within 15 minutes
• Transcript-to-notes workflow available through JustCall (24:37)
  • JustCall provides call transcription and audio recording
  • Transcript can feed tools such as Luna for notes and email drafting
  • Future expansion includes text-message automation using an available API key
• Meeting setup automation deferred where manual work is sufficient (10:14)
  • AI may eventually extract email address, draft message, and create meeting
  • Sales can manually create meeting and send invite during initial implementation
  • Meeting invite automation remains later-stage work
Meeting Management
• Booked-meeting confirmation sequence specified (10:49)
  • Meeting invite sent within 15 minutes when feasible
  • Confirmation email sent the day before meeting
  • Sales calls on meeting day, preferably in the morning, to confirm attendance
  • Hunza handles meeting itself after confirmation
• Missed-meeting recovery sequence defined (11:42)
  • Sales marks missed meeting in CRM
  • Email with alternative times sent immediately or shortly after
  • Sales calls the next day and makes a final follow-up call
  • No response moves lead to nurture
• Meeting and proposal stages separated from core sales follow-up (16:00)
  • Sales books meeting when prospect is ready to engage
  • Hunza handles proposal after meeting
  • Proposal automation remains on roadmap but is secondary to core follow-up system
• Meeting workflow clarified during system review (19:33)
  • Invite and email sent around meeting-booking time
  • Day-before confirmation email followed by meeting-day call
  • Meeting link sent by email
  • Missed-meeting follow-up can return lead to an active follow-up path when contact resumes
Nurture Strategy
• Nurture reserved for engaged but unconverted leads (07:28)
  • Leads that picked up but remain unavailable or unresponsive should not be closed
  • Nurture preserves opportunity for later conversion
  • Leads can remain in nurture after missed callback or missed-meeting sequences
• Nurture cadence set at monthly contact (12:43)
  • Call and email each lead every 30 days
  • Continue until lead wants to work with company or blocks contact
  • Lead history should show prior calls, emails, and outcomes
• Pipeline leakage identified as major operating problem (21:44)
  • Example described: 2,000 new calls can replace follow-up on prior leads
  • Unanswered leads and people requesting emails may receive no further attention
  • New sequence intended to manage leads end to end over weeks or months
Standards And Next Steps
• Sales operating standards requested for follow-up system rollout (02:34)
  • Document average hourly calls per person and total company call volume
  • Define KPIs and performance expectations
  • Document clock-in, clock-out, and break-time practices
  • Waleed asked to prepare standards documentation
• CRM build prioritized ahead of lead-generation work (27:16)
  • Waleed to complete CRM system first
  • Lead-generation work follows CRM implementation
  • Phase three described as almost built, with remaining roadmap items to be reviewed
• Essential scope narrowed for initial release (20:09)
  • Step one and step two treated as essential
  • Proposal stage retained in roadmap but not required for initial build
  • Voice-drop automation deferred and not a current priority
• Implementation timing remains open pending build review (27:26)
  • Waleed to begin work and assess implementation duration
  • Waleed to provide timing after starting system work
  • Hunza invited flow improvements and updates to CRM structure during implementation
