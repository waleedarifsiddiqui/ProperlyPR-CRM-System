# Done rules: always-on dock for calling and email (unit 2.14)

Drafted by the orchestrator on 2026-12-21 and approved by the user the same day ("yes go ahead"). Rules 1 to 6 are the orchestrator's wording. Only the user changes this file.

Background (user's words, 2026-12-21, on seeing the collapsed "Email <org>" and "JustCall Ready" pills): "i like this have it be a permanent feature in the app where anyone can easily access justcall and email and input any number they can or write an email to anyone they want and if you have auto complete with info that would be great"

## Rules

1. The JustCall and Email pills are always present on every page for signed-in users, on desktop and phone, and open the same dialer and compose panel the lead record uses; nothing opens in another window or tab.
2. From the dock a person can dial any number or write to any address, with autocomplete from the CRM's organizations, leads and contacts as they type (name, organization, number or address); picking a suggestion fills the rest.
3. Before a call or send goes out, the number or address is checked: if it belongs to a do-not-call, paused, trashed or do-not-email lead, or an address that unsubscribed, the server refuses and says why; a rep can only reach leads they can see.
4. A call or email that matches a lead is recorded on that lead's timeline exactly as if started from the record; one that matches nothing is recorded in the rep's own call and email history (not on any lead) and shows in Review for admins only if JustCall later reports it as a call to a number no lead has (as today).
5. Email from the dock goes out only from the rep's own Google Workspace mailbox (email.md rule 2); Instantly isn't reachable from the dock, since it sends campaigns, not single emails.
6. `all-features.md` rules apply as always.
