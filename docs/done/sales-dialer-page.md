# Done rules: the Sales Dialer page (unit 2.18)

Drafted by the orchestrator on 2026-12-31 after the gap check. The user: "sales dialer is after nurture". Every word below is the orchestrator's unless quoted; only the user changes this file.

## Rules

1. **What it shows.** The Sales Dialer page (`/sales-dialer`, the sidebar's "Sales Dialer") lists the JustCall Sales Dialer campaigns the CRM knows about (from 2.16 "Add to Sales Dialer" and 2.17's import): name, how many leads are in it, how many were removed (do-not-call, paused, trashed) and when a lead was last added. Opening a campaign lists its leads: organization, person, phone, who added it and when, the lead's current status and last call outcome. Reps see campaigns holding their own leads and only their leads inside; admins see everything.
2. **Live numbers from JustCall are not fetched** on this page; it reads the CRM's own records (`lead_dialer_campaigns`, calls). Dialing still happens in JustCall ("keep JustCall as the phone engine").
3. **From the page.** Each lead row opens the lead (slide-over on a computer, record on a phone). "Add to Sales Dialer" and removals stay where they are (record, slide-over, bulk bar, Settings → JustCall); the page changes nothing itself.
4. `all-features.md` rules apply as always.
