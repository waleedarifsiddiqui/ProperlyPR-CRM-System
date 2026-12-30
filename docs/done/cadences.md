# Done rules: SMS steps inside tracks and stop-on-reply (unit 5.5)

Drafted by the orchestrator on 2026-12-31 from the user's answer "SMS steps inside tracks + stop-on-reply". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Send text steps.** On Settings, admins can add a "Send text" step to any follow-up track (3.7) at a day and time, with a text template (placeholders as email templates have). The step is a task like the others; the rep opens it, the text is prefilled in the dock, and the rep sends it (3.8's refusals apply). No text is sent automatically.
2. **Stop on reply.** When a lead replies by email (5.4) or text (3.8) while it has open steps, those steps are paused with a timeline row and the rep gets a bell "<name> replied, follow-up paused". From the record the rep chooses **Resume** (the steps continue from their dates) or **End the track** (with an outcome that starts the matching next track, or Nurture). A reply that is an automated message (out of office, bounce) does not pause anything.
3. **No cadence builder.** The tracks stay the ones from the diagram; admins change steps' days, times and templates and add text steps, but do not create new tracks (the user's choice over "A full cadence builder").
4. `all-features.md` rules apply as always.
