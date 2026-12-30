# Done rules: platform (units 6.1 workflow rules, 6.2 API and webhooks, 6.3 audit log, 6.4 full export)

Drafted by the orchestrator on 2026-12-31 from the user's answers in chat. The user's words are the quoted option labels: 6.1 "Status or rep changes → notify / create task / add tag"; 6.2 "Read API + a few webhooks, admin-made keys"; 6.3/6.4 "Admins see all, kept forever; export = every table as CSV in a zip". The rest is the orchestrator's wording. Only the user changes this file.

## 6.1 Workflow rules

1. Admins build rules on Settings as "when … then …": **triggers** status changed to X, rep assigned (to anyone or to a named rep), lead reopened; **conditions** optional (work tab, industry, state, tag); **actions** bell notification to a named person or the lead's rep (with a message), create a task on the lead (title, due in N days, owner), add or remove a tag. Several actions per rule; rules can be paused.
2. Rules never change status, rep, do-not-call or anything the user listed as a person's decision; they never send email or text. Every action writes a timeline row naming the rule.
3. A rule runs once per triggering change; the same lead does not trigger the same rule twice for one change, and a rule's action cannot trigger itself or loop.

## 6.2 Public API and webhooks

4. **Keys** are admin-made on Settings like N8N's (2.5): a name, shown once, revocable, with a last-used time.
5. **Read API** (`/api/v1/...`): organizations, leads, calls, emails, texts, tasks, users (no tokens or secrets), with filters, paging and `updated_since`; rate limited; every call logged with the key. No writes (the N8N endpoint stays the write path).
6. **Webhooks:** admins register a URL with a secret; events lead created, status changed, rep assigned, call logged, reply received, text received; payloads signed (HMAC like JustCall's), retried with backoff for 24 hours, a delivery log on Settings with the last response and a "Send test".

## 6.3 Audit log

7. Every change through the CRM (lead writes, settings changes, user management, keys, merges, deletions, exports, sign-ins) is a row with who, what, which record, before and after values where they exist, and when. Admins search by person, record, action and date; reps see nothing. Kept forever. The existing per-lead timeline stays; the log is the global view.

## 6.4 Full export

8. Admins download a zip of every table as CSV (organizations, leads, history, calls, emails sent and received, texts, tasks, tracks, review items, tags, users without tokens or secrets, settings), built by the server with a progress state and a timeline/audit row that it happened and by whom. Files (3.6) are listed with their names and links to download each, not included in the zip.

## All units

9. `all-features.md` rules apply as always.
