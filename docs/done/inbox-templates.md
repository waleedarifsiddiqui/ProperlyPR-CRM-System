# Done rules: Sales inbox and Emails due (unit 5.1), email templates and snippets (unit 5.2)

Drafted by the orchestrator on 2026-12-31 from the user's answers in chat. The user's words are the quoted option labels: 5.1 "A team inbox: admins all, reps their leads' replies"; 5.2 "Admins write templates; reps have personal snippets". The rest is the orchestrator's wording. Only the user changes this file.

## 5.1 Sales inbox

1. One page, "Sales inbox", listing received emails (5.4) newest first with read/unread per person, sender, subject, the first line, and the lead beside each; admins see all, reps the emails on their own leads and unassigned leads. Filters: unanswered, rep, date; search by sender and subject.
2. Opening an email shows the full text and the thread on that lead with a Reply (5.4's) and "Open the lead"; opening marks it read for that person; "Mark unread" exists. An email is "answered" when a reply was sent in its thread after it arrived.
3. A tab **"Emails due"** lists the "Send email" and "Send text" steps due today or overdue for the person (admins: everyone, with a rep filter), each opening the compose panel with its template or draft.
4. Unmatched email stays on Review (5.4); the inbox never shows mail that matched no lead.

## 5.2 AI writes any email (rewritten 2026-12-31)

Rules 5–8 as first drafted (admin-made templates on Settings, personal snippets, both offered in the compose panel) were dropped by the user on 2026-12-31: **"for 5.2 wasnt AI supposed to write the emails i dont think we need templates"**; shown three options, the user chose **"AI writes any email from the record"**, and added **"all the emails are sent from hunza.k"**. The rules below are the orchestrator's wording of that choice, except the quoted words.

5. **Draft with AI for any email.** The compose panel (from the record and from the dock) has a "Draft with AI" control: the rep can type a one-line instruction (what the email is for) or leave it blank, and the CRM drafts the subject and body with the Claude API from the lead's history (the latest call transcripts, earlier emails and replies, the outcome log), the same way follow-up emails are drafted (follow-up.md rules 9 and 9a). The rep edits every word or discards it; nothing is sent until a person presses Send.
6. **No templates screen, no snippets.** There is no admin templates editor and no personal snippets. The built-in templates stay in code only as the fallback when AI isn't set up or a draft fails (as follow-up.md 9 and 9a already say).
7. **Sender.** "all the emails are sent from hunza.k": every email goes out through the shared connection as "ProperlyPR <hunza.k@properlypr.com>" (2.15). No per-rep mailbox connection.
8. **Signature.** See follow-up.md rule 9b: emails are signed as ProperlyPR with the shared phone number, never with the rep's name or phone; the `{rep_name}` and `{rep_phone}` placeholders are removed from the built-in templates.
9. `all-features.md` rules apply as always.
