# Done rules: every meeting on Hunza's calendar (unit 3.19)

Written by the orchestrator on 2027-01-01. The user, 2027-01-01: **"every meeting goes to hunza it is on his calendar now, the reps have nothing to do with it."** Hunza in the demo of 2026-12-31: "if there's a meeting booked everything needs to come to me… All meetings go through me"; "So I own every meeting." Quoted words are the user's or Hunza's; the rest is the orchestrator's wording. This replaces the per-rep calendar of `docs/done/meetings.md` where the two differ, and answers open question 133. Only the user changes this file.

## Rules

1. **One calendar.** An admin connects **one** Google Calendar on Settings, the company meetings calendar (Hunza's). Reps connect nothing and see no calendar connection on Settings. Every meeting the CRM books, from any rep's lead, is created on that calendar with Hunza as organizer; the invite goes to the lead (and any guest typed), not to the rep. *Orchestrator's reading of "the reps have nothing to do with it", open to correction:* the rep is not a guest and gets no invite; the CRM still shows the meeting to the rep on the lead, on Today and on Meetings, so they know it happened.
2. **Booking.** "Book a meeting" on the lead uses the company calendar's free slots (rule 1 replaces the rep's free/busy). **Meeting booked chosen as a status with an agreed time** (the dropdown's note box, `follow-up.md` 1b) creates the same meeting, so both paths do the same thing and the lead appears on Meetings and Today either way (Hunza in the demo booked by status and found nothing on Meetings).
3. **Sync, reschedule, cancel, outcome** work as in `meetings.md`, against the company calendar. Moves and cancellations made in Google Calendar still ask the lead's rep what to log.
4. **Already-connected rep calendars** are disconnected by the release with a Settings note; meetings already booked on them stay as records with their calendar event untouched (known limit: they will not sync any more). `docs/deployment.md` says what the admin does on release day.
5. `all-features.md` rules apply.

## Out of scope
Several company calendars; round-robin booking; choosing a different organizer per meeting.

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". **R04** adds: the effective invite deadline is the earlier of the 15-minute policy deadline and the meeting start (the policy deadline stays in history); reminders whose time has passed are skipped; agreed slots show on Meetings as pending or confirmed; at or after the start, stale sends are blocked and the panel offers Verify outcome or Reschedule, with no inferred no-show; Hunza is the host of every meeting and the rep who booked it keeps the booking credit (rule 1's reading stands: the rep is not on the invite). See `docs/done/second-walkthrough-runs.md`.
