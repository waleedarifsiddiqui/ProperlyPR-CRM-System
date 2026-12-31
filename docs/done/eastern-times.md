# Done rules: times in US Eastern, and the agreed-time bug (unit 3.15)

Written by the orchestrator on 2027-01-01 from the management demo of 2026-12-31 (Hunza Khan, transcript) and the user's answer "yes to everything else, have these being worked on asap". Quoted words are Hunza's from the demo or the user's; everything else is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Eastern on screen.** Hunza: "it says January 1st PKT. So it is not US based. I mean, you should be just US based… I really don't care about [PKT]"; "fix the freaking time zone because here's Eastern somewhere, it's Pakistan". The user (Waleed, in the demo): "I can fix it all to your time." *Orchestrator's wording:* every date and time the CRM shows (Today, the bell, the record and slide-over, timelines, Sales inbox, Meetings, Nurture, Calls, lists and exports) is shown in **US Eastern** by default. Each user can pick their own time zone on Settings (Eastern is the default for everyone); an admin can set it for a user. The lead's own local time stays shown next to a due time where it is today, because reps call across US zones. Nothing is shown in PKT unless a user chooses it.
2. **A typed time means Eastern.** Hunza entered a callback for "2:30pm" and the CRM saved it as a PKT time, showing "11:35" / "12:31" for the lead. *Orchestrator's wording:* a time a person types or picks (the Callback requested agreed time, a task's due time, a meeting time, a rescheduled step) is read in that person's time zone from rule 1 (Eastern by default), never in the browser's or the server's zone, and the box says which zone it is in. Existing saved times are instants and do not change.
3. **Follow-up day counting is unchanged:** rule 2 of `docs/done/follow-up.md` (US Eastern calendar days, every day counts) already matches.
4. `all-features.md` rules apply.

## Out of scope
Changing JustCall's or Google Calendar's own time zones; the PKT 15-second clocks' internals beyond the zone they format in.

## Governed by the second walkthrough (2027-01-01)

The user: "pick the new R numbered rules over the old ones". The shared rule governs: **every time shown to a rep is US Eastern; the device's time zone never changes what a list contains.** Rule 1's per-user time zone setting is withdrawn: Eastern only, no setting. Rule 2 (a typed time is Eastern) stands and is checked by **R08-B**. See `docs/done/second-walkthrough-runs.md`.
