# Done rules: meetings (unit 5.6)

Drafted by the orchestrator on 2026-12-31 from the user's answer "Each rep's own calendar". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Connection.** Each rep (and admin) connects their own Google Calendar from Settings with the Calendar scope added to the existing Google sign-in; tokens are stored as the shared mailbox's are (encrypted); disconnect from Settings. The Calendar scope must be on the Google consent screen (user's step).
2. **Booking from the CRM.** From the record, "Book a meeting" shows the rep's free slots (their calendar's busy times) in the lead's local time and PKT; picking one creates the event on the rep's calendar with the lead's person as guest, a Google Meet link, the organization in the title and the CRM link in the description; the lead moves to Meeting booked with the time (3.7c's track starts from this). Hunza, or anyone else, can be added as a guest.
3. **Changes.** Rescheduling or cancelling from the CRM updates the calendar event; changes made in Google Calendar are read back by the scheduled-jobs timer (5.4) within a few minutes and reflected on the lead (new time, cancelled → "Missed meeting"/"Cancelled" is the rep's call; the CRM shows the change and asks).
4. **Where meetings show.** The lead record, Today ("Your meetings" for the day), and a Meetings page listing upcoming and past meetings (reps their own, admins all) with the outcome logged afterwards (held, no-show, rescheduled).
5. **Booking links** (a lead picks a time themselves) are out of scope here; the user chose the rep's own calendar without a public link.
6. `all-features.md` rules apply as always.
