# Done rules: email from the CRM (unit 2.10)

Drafted by the orchestrator on 2026-12-20 and approved by the user the same day. Rules 1 to 6 are the orchestrator's wording, approved by the user with: "Yes, create a cool UI for it like with justcall and yes to everything else". Rule 7 is the user's own words from that answer. Only the user changes this file.

Background (user's words, 2026-12-20):
- "can you make it so that the email is sent via the app itself and not through an external browser?"
- "Use Google Workspace for individual emails and Instantly for automated email campaigns. i was able to send an email from a personal gmail instead of the google workspace one, give reps the choice if they want to send an email via the instantly or through their google workspace account and anything else isnt accepted."

## Rules

1. Email from the CRM is sent by the app itself, never by opening an external mail program or browser tab; the `mailto:` links are removed everywhere.
2. A rep has exactly two ways to email a lead: send one email from their own properlypr.com Google Workspace mailbox, or add the lead to an Instantly campaign. No other address or account can be used; the sending account is always the one the rep signed in with.
3. The server refuses to send to a lead that is do-not-call, paused, do-not-email, or Email allowed = No; the button being hidden isn't enough.
4. Every email sent from the CRM appears on the lead's timeline (who, when, subject), live, and a copy sits in the rep's own Gmail Sent folder.
5. The first time a rep sends, Google asks them once for permission to send mail on their behalf; the CRM stores that permission securely and never sees their password; an admin can see which reps have connected and a rep can disconnect.
6. `all-features.md` rules apply as always.
7. User: "create a cool UI for it like with justcall".
