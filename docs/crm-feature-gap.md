# Feature gap: ProperlyPR CRM vs mainstream sales CRMs

Written 2026-12-19 by the orchestrator at the user's request. Compared against the public feature sets of HubSpot Sales Hub, Pipedrive, Close, Zoho CRM and Freshsales (sources at the end). "Built" means passed its review gate; "Planned" means on `docs/roadmap.md`; "Gap" means no CRM unit covers it yet. Items in the Gap column are candidates, not commitments: only the user adds them to the roadmap.

## 1. Lead and organization management

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Organizations and contacts with full record, timeline, notes | All | Built (1.2b, 1.5) |
| Pipeline board with drag-and-drop, list views, saved filters, search, bulk actions | All | Built (1.2b) |
| Lead working fields: next step, due date, agreed time | All (as activities/tasks) | Built in 1.6 (in progress) |
| CSV import with column mapping, dedupe, error review | All | Built (1.4), reps in 1.6 |
| Add a record by hand | All | Planned (1.7) |
| Soft delete / restore | All | Planned (1.7) |
| Multiple contacts per organization | All | Later (data model allows it; UI is one lead per organization) |
| Duplicate detection and merge for records edited or created by hand | HubSpot, Pipedrive, Close, Zoho | Gap: only the import dedupes; merge is "admins, later" |
| Custom fields, custom pipelines, custom statuses | All | Gap: fixed 24 CSV fields and fixed call-outcome statuses (fine for one team; becomes a gap if the business changes) |
| Tags / labels on records | HubSpot, Pipedrive, Zoho | Gap |
| Files and attachments on a record | All | Gap |
| Deal value, expected close date, win probability | All | Gap: "Reported revenue" is organization data, not deal size; Forecast (3.3) has no value to forecast with |
| Lead source and attribution | All | Built (Research source, Work tab, import batch) |

## 2. Working the day

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Today / activity dashboard | All | Built (1.2b) |
| Tasks and reminders with notifications (email, push, in-app) | All | Gap: next step + due date exist, but no task list beyond the lead, no reminders, no notification channel |
| Notifications: lead assigned to you, mention, overdue follow-up | All | Gap |
| Comments and @mentions on a record | HubSpot, Pipedrive, Zoho | Gap: notes only, no mentions |
| Command palette / quick search | HubSpot, Pipedrive | Built (1.2b) |
| Mobile | Native apps | Built as mobile-first web (done rule 3); no native app, no push notifications |
| Nurture / long-cycle follow-up | Sequences | Later (Nurture ~90 days) |

## 3. Calling

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Click-to-call from the record | All | Planned (Sales Dialer, Later; JustCall phase 2) |
| Automatic call logging with outcome | Close, HubSpot, Pipedrive (via providers) | Planned (2.1 JustCall webhook sets status) |
| Call recordings, transcripts, AI summaries | Close, HubSpot, Freshsales | Planned (2.3, from JustCall) |
| Unmatched / multi-match number handling | Rare | Planned (2.2); stronger than most |
| Power dialer / predictive dialer, voicemail drop | Close, Zoho, Freshsales | Gap beyond click-to-call (JustCall offers these; the CRM would only export lists, 2.4) |
| Do-not-call enforcement across calls, texts, email, export | Partial in most (consent fields) | Built, server-side (done rules 2 and 5); stronger than most |

## 4. Email and SMS

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Send email / SMS from the record with history | All | Planned (4.2, 4.3) |
| Shared inbox, emails due | HubSpot, Pipedrive, Close | Planned (4.1) |
| Two-way Gmail/Outlook sync (replies land on the record) | All | Gap: not specified in phase 4 |
| Email templates and snippets | All | Gap |
| Open / click tracking | All | Gap |
| Multi-step sequences / cadences across email, SMS and call tasks, stopping on reply | HubSpot, Close, Pipedrive, Zoho, Freshsales | Gap |
| Bulk email | HubSpot, Close | Gap (and risky with DNC; would need the same server-side refusal) |
| Meeting scheduler / booking links, calendar sync | HubSpot, Pipedrive, Zoho, Freshsales | Later (Meetings); scheduler and Google Calendar sync not specified |

## 5. Automation and routing

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Workflow rules (when X happens, do Y) | All | Gap |
| Lead assignment rules: round-robin, by territory/industry, on import | Pipedrive, Zoho, Freshsales, HubSpot | Gap: assignment is manual or from the CSV's "Assigned rep" column |
| Lead scoring / AI prioritisation | HubSpot, Zoho, Freshsales | Gap |
| Web forms / inbound lead capture | All | Gap (N8N endpoint 2.5 covers notes only) |
| AI assistant (drafting, summaries, next-best-action) | HubSpot, Close, Zoho | Partial: AI call notes from JustCall (2.3); nothing else planned |

## 6. Reporting

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Pipeline overview and conversion | All | Planned (3.1, 3.2) |
| Activity reports: calls per rep, talk time, outcomes | All | Planned (3.2) if calls data (phase 2) feeds it |
| Forecast | All | Planned (3.3), but see deal value gap |
| Goals / quotas and leaderboards | HubSpot, Pipedrive, Close, Zoho | Gap |
| Custom report builder, dashboards per user | All | Gap |

## 7. Admin, security and data

| Capability | Mainstream CRMs | ProperlyPR CRM |
| --- | --- | --- |
| Roles, approval, per-user permissions | All | Built (1.2, 1.3); matrix decided 2026-12-19 |
| Domain-restricted SSO | All (paid tiers) | Built (Google Workspace only, server-side) |
| Audit log of who changed what | Zoho, HubSpot, Salesforce | Partial: per-lead timeline with actor; no global, searchable audit log; user-management events are recorded |
| Data export of everything | All | Partial: CSV export of filtered lists; no full backup export from the UI (Railway handles database backups) |
| Public API, outbound webhooks, Zapier/Make | All | Gap: only the inbound N8N endpoint (2.5) is planned |
| Live updates between users | HubSpot, Pipedrive | Built (1.2b); needs the LISTEN/NOTIFY transport before multi-instance hosting |
| Dark mode, accessibility | Mixed | Built (1.2b) |

## Where ProperlyPR CRM is ahead

- Do-not-call enforced in the server for every channel, with a sticky flag that survives status changes and re-imports.
- Import review queue (unmatched reps, missing/shared phones, invalid rows) and planned handling of calls that match no lead or several.
- Live updates and a mobile-first UI without a native app.
- Approval gate for new sign-ins.

## Gaps that matter most for an outbound calling team (orchestrator's view)

1. **Tasks, reminders and notifications** (section 2): reps need to be told about due follow-ups and new assignments without opening Today.
2. **Email templates, tracking and two-way sync** (section 4): makes phase 4 useful rather than a bare "send".
3. **Lead assignment rules** (section 5): round-robin or by work tab on import, so admins don't hand out leads by hand.
4. **Sequences / cadences** (section 4): after JustCall and email exist; the multi-touch follow-up is what outbound teams live on.
5. **Duplicate merge and tags** (section 1).
6. **Deal value and close date** (section 1): without them Forecast (3.3) can only count leads.
7. **Calendar sync and booking links** (section 4) for Meetings.
8. **Attachments** on a record (section 1).
9. **Goals / quotas and leaderboard** (section 6).
10. **Outbound webhooks / API** (section 7) so N8N and other tools can react to CRM changes.

## Sources

- HubSpot Sales Hub: https://www.hubspot.com/products/sales ; https://pipeline.zoominfo.com/sales/hubspot-features ; https://www.capterra.com/p/214215/HubSpot-SalesHub/
- Pipedrive: https://www.pipedrive.com/en/crm/features/crm-functions ; https://pipeline.zoominfo.com/sales/pipedrive-features ; https://geekflare.com/guides/pipedrive-crm-review/ ; https://pipedrive.com/product-updates
- Close: https://close.com/features/ ; https://pipeline.zoominfo.com/sales/close-crm-features ; https://close.com/blog/outbound-crm
- Zoho CRM vs Freshsales: https://www.zoho.com/crm/compare/freshsales.html ; https://pipeline.zoominfo.com/sales/freshsales-vs-zoho-crm ; https://www.privyr.com/crm-comparison/zoho-vs-freshsales/
- Feature checklists: https://www.nutshell.com/blog/best-crms-for-outbound-sales ; https://fitsmallbusiness.com/crm-features-functionality/ ; https://www.nutshell.com/blog/what-to-look-for-in-a-crm
