# Done rules: comments with @mentions (unit 3.5)

Drafted by the orchestrator on 2026-12-31 from the user's answers in chat. The user's words are the quoted option labels: notification "Bell only"; access "The mention opens that record to them, read-only". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Comments.** Anyone who can see a lead can write a comment on its record and slide-over; comments show on the timeline in order with the rest, with the author, the time in PKT, and the text as written (line breaks kept, no formatting). The author can edit or delete their own comment (edited comments say "edited"); admins can delete any comment. A deleted comment leaves a "comment removed" row.
2. **Mentions.** Typing "@" in a comment opens a picker of approved users (name and email); picking one inserts the mention. A mention is shown as the person's name, highlighted.
3. **Notification: bell only.** Each mentioned person gets a bell notification "<author> mentioned you on <organization>" (3.2a's `notifications` table, new kind `mention`) that opens the record scrolled to the comment. Mentioning yourself, or the same person twice in one comment, notifies once. No email.
4. **Access through a mention.** A mentioned rep who cannot normally see the lead (another rep's lead) can open that record read-only: they can read the record, the timeline and the comments and write comments, but cannot edit the lead, change status, call, email, text, assign or delete. This access lasts while the comment exists and is shown on the record ("You can see this lead because <author> mentioned you"). Admins and the lead's rep are unchanged.
5. **Live.** New comments appear on open records without a refresh (`lead.changed`).
6. **Never the lead.** A comment never changes the lead's status, rep, do-not-call or anything else.
7. `all-features.md` rules apply as always.
