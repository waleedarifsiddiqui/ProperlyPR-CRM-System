# ProperlyPR CRM: read API and webhooks

For developers who connect another tool to the CRM (unit 6.2; done rules `docs/done/platform.md` 4 to 6). The API only reads. Writing into the CRM from outside stays with the N8N endpoint (`docs/n8n.md`).

## Keys

An admin makes a key on **Settings → API keys**: give it a name (the tool that will use it), copy the key from the dialog (it starts `ppr_` and is shown once), and keep it secret. The card lists each key with its first characters, who made it and when, when it was last used (updated at most once a minute) and its latest 20 requests. **Revoke** stops a key at once; its log stays.

Send the key on every request:

```
Authorization: Bearer ppr_...
```

**What a key sees:** everything an admin sees, because only admins make keys: every organization, lead, call, email and task, whoever's they are. There are no per-key scopes and no rep-level keys. Never returned: tokens, secrets, key hashes, a lead's permission evidence, JustCall's raw payloads and AI transcripts, Gmail ids and raw headers.

## Requests

Base URL: `https://<crm host>/api/v1`. `GET` only; `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS` are answered `405` (no CORS: the API is for servers, not browsers).

| Path | What |
| --- | --- |
| `GET /api/v1` | The list of resources |
| `GET /api/v1/<resource>` | One page of a list |
| `GET /api/v1/<resource>/<id>` | One record (records in Trash too, with `deleted_at` set) |

Every answer is JSON. A list is `{ "data": [ … ], "next_cursor": "…" | null }`; a record is `{ "data": { … } }`. Field names are snake_case; times are ISO 8601 in UTC (`2027-01-01T15:04:05.123Z`); dates without a time (a lead's `due_date`) are `YYYY-MM-DD`. Errors are `{ "error": "what went wrong", "status": 400 }`:

| Status | When |
| --- | --- |
| 400 | An unknown or malformed parameter (unknown parameters are refused, so a typo isn't silently ignored) |
| 401 | No key, an unknown key, or a revoked key |
| 404 | No such resource, or no record with that id |
| 405 | Not a GET |
| 429 | Over the rate limit (see below); wait `Retry-After` seconds |
| 500 | Something failed on the CRM's side |

### Paging and syncing

Every list is ordered by `updated_at`, then `id`, oldest first.

- `limit`: 1 to 500, default 100.
- `cursor`: the `next_cursor` of the previous page. Keep the other parameters the same. `next_cursor` is `null` on the last page.
- `updated_since=<ISO time>`: only records changed at or after that time. To keep a copy in step, remember the largest `updated_at` you have seen and ask with `updated_since` set to it next time (a record at exactly that time comes again; match on `id`).

A record changed while you page moves to the end of the list, so it is seen again rather than skipped.

### Resources and filters

| Resource | Filters | Notes |
| --- | --- | --- |
| `organizations` | `rep=<user id>` or `rep=none`; `include_trashed=1` | `do_not_call` is true when any of its leads is do not call; `lead_ids` lists its leads |
| `leads` | `status=<status>[,<status>…]`; `rep=<user id>` or `rep=none`; `organization=<id>`; `include_trashed=1` | `do_not_call` and `do_not_email` are on every lead |
| `calls` | `lead=<id>`; `since=<ISO time>` (the call's start, or when it was stored if JustCall sent no start) | Calls JustCall reported, matched to a lead or not (`lead_id` null) |
| `emails` | `lead=<id>`; `since=<ISO time>` (sent or received at); `direction=sent` or `received` | `direction` `sent`: sent from the CRM; `received`: in the shared inbox (`lead_id` null while it is on Review). Instantly campaign emails aren't included |
| `tasks` | `lead=<id>`; `owner=<user id>` or `owner=none`; `open=1` (open only) or `open=0` (done or cancelled) | |
| `users` | none | `id`, `name`, `emails` (the sign-in email first, then extra ones), `role`, `status`, `created_at`, `updated_at` only |

Trash: lists leave organizations and leads in Trash out unless `include_trashed=1`; a trashed record has `deleted_at` set. Moving an organization to Trash (or back) changes the organization's `updated_at`, not its lead's: a client syncing leads with `updated_since` should also sync organizations and treat a lead whose organization is in Trash as trashed. Likewise an organization's `do_not_call` follows its leads without changing the organization's `updated_at`. Lead statuses: `new`, `meeting_booked`, `interested`, `requested_more_info`, `email_requested`, `not_interested`, `no_answer`, `not_connected`, `voicemail`, `do_not_call`, `callback_requested`, `missed_meeting`, `nurture`, `closed_for_now`, `won` (`src/lib/status-values.ts`); an unknown one is refused with the list.

Example:

```
curl -H "Authorization: Bearer $KEY" "https://crm.example.com/api/v1/leads?status=interested&limit=50"
```

### Rate limit and log

Each key may make **600 requests a minute**: a token bucket of 600 that refills at 10 a second, so a burst of up to 600 goes through at once and then about 10 a second. Over it, `429` with `Retry-After` (seconds). Every answer to a request with a valid key carries `X-RateLimit-Limit` and `X-RateLimit-Remaining`. The count is kept in memory by each server process; with several instances each allows 600.

Requests without a valid key (none, unknown or revoked) are limited per caller address (30 a minute); beyond that they get `429` and aren't logged. The address is the one the hosting proxy reports (`x-real-ip`, else the first `x-forwarded-for`), as for the N8N endpoint.

Every request is logged (key, method, path with query string, status, milliseconds) and kept 30 days. Never put the key in the URL; if one is there by mistake (`ppr_…`, or a parameter named like key, token or secret) it is logged as "[redacted]". The key's card on Settings shows its latest 20.

## Webhooks

An admin adds a webhook on **Settings → Webhooks**: the URL (https, or http), a secret (typed by the admin, 16 characters or more, or left empty for the CRM to make one, shown once), and the events. A webhook can be paused (it gets no new events; deliveries already waiting wait), edited (URL and events), or deleted. **Send test** posts a `webhook.test` event at once.

### Events

| Event | When | `data` |
| --- | --- | --- |
| `lead.created` | A lead is added (Add organization, a CSV import or an import from a Google Sheet link, an N8N push, a Sales Dialer campaign import, "Create lead from this call") | The lead, with the rep it ended up with |
| `lead.status_changed` | A lead's status changes: a person, a JustCall disposition, Instantly, or the follow-up system moving it on | The lead, plus `previous_status` and `logs_outcome` (true when the change logged a call outcome) |
| `lead.rep_assigned` | A lead is given to a rep (by a person, the assignment rules, or a call claiming it); not sent when it is unassigned | The lead, plus `previous_assigned_rep_id` |
| `call.logged` | A call's "call completed" event arrives from JustCall (once per call) | The call |
| `email.reply_received` | An email from a lead is put on the lead (by the inbox check, or attached from Review), automatic answers (out-of-office and the like) included | The email |

A lead created with a status and rep sends only `lead.created`, not a status or rep event for the same moment. `data` is the record exactly as the API returns it at the moment of the event.

### What is posted

```
POST <your URL>
Content-Type: application/json
User-Agent: ProperlyPR-CRM-Webhooks/1
X-ProperlyPR-Event: lead.status_changed
X-ProperlyPR-Delivery: <delivery id>
X-ProperlyPR-Signature: t=1798786800,v1=5f2b…

{"id":"<event id>","event":"lead.status_changed","created_at":"2027-01-01T15:00:00.000Z","data":{ …the lead…, "previous_status":"new","logs_outcome":true}}
```

The event `id` is the same for every webhook that got the event and for every retry: use it to ignore repeats.

### Retries

Any 2xx answer within 10 seconds counts as delivered. Anything else (another status, a redirect, a timeout, no connection) is tried again after 1 minute, 5, 15 and 60 minutes, then every hour, until 24 hours after the event; then it is marked failed. Settings shows each webhook's latest 20 deliveries with their status, the answer's code and first 500 characters, the number of attempts, the next try, and **Retry now**. Delivery logs are kept 30 days.

### Checking the signature

`v1` is the hex HMAC-SHA256, keyed with the webhook's secret, of the timestamp, a dot and the raw body: `"<t>.<body>"`. Check it against the raw body (before parsing), compare in constant time, and refuse old timestamps. In Node:

```js
const { createHmac, timingSafeEqual } = require("node:crypto");
function verify(secret, header, rawBody) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false; // older than 5 minutes
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const given = String(parts.v1 ?? "");
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
```

JustCall signs its own webhooks to the CRM in a similar way (an HMAC-SHA256 with a timestamp); this scheme also covers the body.
