# Done rules: Instantly.ai email outreach (phase 2b, units 2.7–2.9)

Set on 2026-12-20. These apply in addition to `docs/done/all-features.md`. Only the user changes this file.

## How these rules came about

The orchestrator drafted rules 1–8 below on 2026-12-20 and the user approved them as written the same day ("yes"). The user's own answers that shape them are quoted in `docs/decisions.md` under "Instantly (phase 2b), answers of 2026-12-20": the account is on the Hyper Growth plan ("we have hypergrowth"), a real reply sets Email requested ("yes do that"), campaign threads are answered through Instantly's mailbox and everything else through Google Workspace ("sure"), and campaigns are shown per rep: "if a campaign is shared between two reps show them that if not then individual, admins assign it".

## Rules

1. Instantly sends the campaign email; the CRM decides who may be added. A lead that is do-not-call, paused, or has Email allowed = No can never be added to a campaign; the server refuses it, not just the button.
2. Every Instantly event (sent, opened, clicked, replied, auto-reply, bounced, unsubscribed) lands on the lead's timeline, matched by email address, live without a refresh. An event for an address no lead has goes to Review.
3. Status changes from Instantly follow a fixed mapping file, like JustCall's; a real reply never moves a lead backwards (never from Interested to Email requested, never from any status to New).
4. An unsubscribe or a "stop" reply marks the lead do-not-email at once, server-side, and it is removed from every campaign; only an admin can clear that mark.
5. A bounce clears nothing and deletes nothing: it adds a Review item "email bounced" so a person fixes the address.
6. Nothing the CRM sends to Instantly changes a status, rep, or do-not-call flag in the CRM; adding to a campaign is logged on the timeline with the campaign name and who did it.
7. Instantly's API key lives only in `.env` and the hosts' variables, never in the repo or the browser.
8. `all-features.md` rules apply as always.
