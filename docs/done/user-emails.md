# Done rules: one person, two sign-in emails (unit 3.31)

Written by the orchestrator on 2027-01-01 from the user's words. Quoted words are the user's; the rest is the orchestrator's wording, open to correction. Only the user changes this file.

## Background

Production has two user rows named Hunza Khan: `hunza@properlypr.com` (admin, approved, last sign-in 2026-12-21) and `hunza.k@properlypr.com` (admin, approved, signs in daily; the shared Gmail sender). Asked which email stays, the user decided neither goes.

## Rules

1. User: **"give hunza both emails, so one user two emails"**. *Orchestrator's wording:* a person can have more than one sign-in email. Signing in with either Google account lands on the same CRM user: same role, same leads, tasks, meetings, notifications, settings and history. The two Hunza rows are merged into one on production by a migration or an admin action; nothing he owns is lost and nothing is duplicated.
2. *Orchestrator's reading, flagged:* wherever the CRM matches a person by email today (JustCall agent matching under "each person's JustCall login email must equal their CRM sign-in email"; the shared-sender grant for hunza.k@properlypr.com; approvals; mentions), any of the person's emails matches. Hunza's email in outgoing mail stays hunza.k@properlypr.com (`sender-identity.md`).
3. All sign-in emails must still be @properlypr.com Google Workspace accounts (`all-features.md` rule 1). An admin can add or remove a person's extra email on the Team page; a person cannot add one for themselves.
4. `all-features.md` rules apply (rule 4 waived for this batch, see `docs/decisions.md`).
