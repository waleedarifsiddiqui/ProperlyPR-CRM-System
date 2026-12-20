# Sending research from N8N to the CRM

This is for whoever builds the N8N workflows that research prospects (news, filings, website facts). It explains how to set up the **HTTP Request** node that sends what a workflow found into the CRM.

N8N can only **add** information to the CRM. It can add a research note to an organization, add a new organization, and fill in fields that are still empty. It can never change a lead's status, assign reps, touch do-not-call, delete anything, or contact anyone (see "Three things N8N can never do" at the end).

## 1. Get a key for the workflow

Every workflow has its own key. An admin creates it in the CRM:

1. Open **Settings → N8N**.
2. Click **New key** and type the workflow's name, for example `Prospect research`. Everything the workflow adds shows in the CRM as made by **N8N (Prospect research)**, so pick a name people will recognise.
3. The key is shown **once**. Click **Copy key** and paste it straight into N8N (step 2 below). If it gets lost, revoke it on the same screen and create a new one.

Revoking a key stops that workflow at once: everything it sends afterwards is refused. What it already added stays.

A workflow sending a missing or mistyped key is refused (401), and after 10 of those in 10 minutes the CRM refuses every request from that N8N server that has no valid key until the 10 minutes are up. Workflows with a valid key keep working. A revoked key is refused but doesn't count towards the 10.

The same screen shows the latest 20 requests the CRM received, including refused ones and why, which helps when a workflow isn't working.

## 2. Set up the HTTP Request node

| Setting | Value |
| --- | --- |
| Method | `POST` |
| URL | the CRM's address followed by `/api/n8n/push`, for example `https://crm.example.com/api/n8n/push` (ask an admin for the CRM's address) |
| Authentication | None (the key goes in a header instead) |
| Send Headers | On. Name `Authorization`, value `Bearer ` followed by the key (one space after `Bearer`) |
| Send Body | On. Body Content Type `JSON`, "Specify Body" `Using JSON` |
| Response | the CRM always answers with JSON (see "What the CRM answers") |

Send **one message per request**. To send many organizations, let the node run once per item. A workflow can send up to **60 messages a minute**; a message can be up to **64 KB**.

## 3. The four kinds of message

Every message has a `kind`. Copy one of the examples below and replace the values with expressions from your workflow (for example `{{ $json.summary }}`).

### Naming the organization

`note`, `signal` and `fill` are about an organization that is already in the CRM. Name it with **exactly one** of these:

- `{ "id": "…" }`: the CRM's own id for the organization (the long code at the end of its page's address, after `/organizations/`). The safest choice.
- `{ "ein": "23-7057664" }`: its EIN (dashes and spaces are fine; it must have nine digits).
- `{ "name": "Harbor Arts Fund", "domain": "harborarts.org" }`: its name **and** its website's domain, both. Capital letters, extra spaces, `https://`, `www.` and anything after the domain don't matter. A name on its own is never enough, because many organizations share a name.

Only exact matches count; the CRM never guesses. If nothing matches, or more than one organization matches, the message is refused and nothing is saved (see the error codes). Organizations in Trash are never matched.

### `note`: a research note

Adds a note to the organization's timeline. Up to 4,000 characters of text, and an optional title (up to 200).

```json
{
  "kind": "note",
  "organization": { "id": "9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f" },
  "title": "2024 annual report",
  "text": "Revenue grew 12% to $1.4M. New board chair: Maria Lopez. Expanding the after-school program to Asbury Park.",
  "idempotencyKey": "annual-report-run-2026-12-20-9f1c2d3e"
}
```

### `signal`: a short signal

The same as a note, for things like a funding round, a new hire or a news mention. The note starts with the signal's type ("Signal: Funding round.") and ends with the link, if you send one.

```json
{
  "kind": "signal",
  "organization": { "ein": "23-7057664" },
  "signal": "Funding round",
  "text": "Received a $250,000 grant from the State Arts Council.",
  "url": "https://news.example.org/arts-council-grants-2026"
}
```

`signal` is up to 60 characters; `url` must start with `http://` or `https://`.

### `organization`: a new organization

Adds an organization exactly as a row of a CSV import would: status **New**, **no rep**, and the same checks. If the CRM already has an organization with the same EIN, or the same name and domain, that one is **filled in** instead (empty fields only), and no second copy is made. Problems the checks find (no phone, a phone that isn't a US number, a phone another organization has, a phone of a do-not-call lead) go on **Review** for a person to sort out, marked "Added by N8N (workflow name)".

```json
{
  "kind": "organization",
  "fields": {
    "name": "Shore Literacy Project",
    "ein": "81-2345678",
    "website": "https://www.shoreliteracy.org",
    "domain": "shoreliteracy.org",
    "mailingAddress": "12 Main St, Belmar, NJ 07719",
    "mission": "Free adult literacy classes in Monmouth County.",
    "reportedRevenueUsd": 125000,
    "personName": "Ana Ruiz",
    "contactRole": "Executive Director",
    "phone": "(732) 555-0142",
    "workingEmail": "ana@shoreliteracy.org"
  }
}
```

`name` is required. Every other field is optional; leave out what you don't have.

### `fill`: fill in empty fields

Fills in fields of an existing organization **that are still empty**. A field that already has a value (perhaps one a rep typed) is left exactly as it is, and the answer lists it under `skipped`. A phone or email goes through the same checks as an import, so a phone shared with another organization or with a do-not-call lead goes on Review. A phone filled in on a do-not-call lead pauses outreach to every other lead with that number until someone resolves it on Review (the pause is N8N's change on their timelines).

A fill is refused (409, nothing saved) if it would give the organization an EIN that another organization in the CRM already has, or a domain that would make its name and domain the same as another's: the two would then look like one. The answer's `fields` says which. Leave that field out, or check you named the right organization.

If the organization's lead is in Trash, the fill is refused with 404: N8N doesn't bring back what a person put in Trash. The same goes for an `organization` message that matches such an organization.

```json
{
  "kind": "fill",
  "organization": { "name": "Harbor Arts Fund", "domain": "harborarts.org" },
  "fields": {
    "personName": "Maria Lopez",
    "contactRole": "Board Chair",
    "focusArea": "A20",
    "researchSource": "2024 Form 990"
  }
}
```

### The fields `organization` and `fill` accept

| Field | What it is |
| --- | --- |
| `name` | Organization name (`organization` only; `fill` can't rename) |
| `ein` | EIN |
| `website` | Website address |
| `domain` | Website domain |
| `mailingAddress` | Mailing address |
| `focusArea` | IRS focus-area code |
| `mission` | Mission / programs |
| `reportedRevenueUsd` | Reported revenue in US dollars (a number) |
| `taxPeriod` | Tax period, `YYYY-MM` |
| `researchNotes` | Research notes |
| `researchSource` | Where the research came from |
| `personName` | Contact's name |
| `contactRole` | Contact's role |
| `phone` | Contact's phone (a 10-digit US number, any format) |
| `workingEmail` | Contact's working email |
| `publishedEmailCandidate` | An email address published by the organization |

Any other field is refused (see 400 below), so a typo is noticed instead of being quietly dropped. A value that can't be read (a phone that isn't a US number, a revenue that isn't a number) isn't saved and is listed under `unreadable` in the answer.

### Sending the same thing twice

Add `"idempotencyKey"` (any text up to 200 characters that is unique to this piece of research, for example the run id plus the item id) to any message. If the workflow retries and sends the same key again within 24 hours, the CRM answers as it did the first time (with `"replayed": true`) and saves nothing twice.

## 4. What the CRM answers

Success (HTTP 200):

```json
{
  "ok": true,
  "kind": "fill",
  "organizationId": "9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f",
  "result": { "filled": ["personName", "contactRole"], "skipped": ["focusArea"], "unreadable": [] },
  "review": []
}
```

`review` lists what was put on Review, if anything (`missing_phone`, `duplicate_phone`, `dnc_phone`). For `organization`, `result.action` says whether it was `created` or `updated`.

Refused (nothing was saved):

```json
{ "ok": false, "error": "not_allowed", "detail": "N8N can't change a lead's status. Remove status from the message; nothing was saved.", "fields": ["status"] }
```

| Code | Means | What to do |
| --- | --- | --- |
| 400 | The message is malformed, misses something required, or has a field the CRM doesn't accept (`fields` names it) | Fix the node's JSON |
| 401 | No key, a wrong key, or a revoked key | Check the `Authorization` header; ask an admin for a new key |
| 404 | No organization (outside Trash) matches, or its lead is in Trash | Check the id, EIN or name and domain; a person can restore it from Trash |
| 409 | More than one organization matches (the answer says how many), or a `fill` would give it another organization's EIN or name and domain (`error` is `key_conflict`, `fields` names it) | Send the organization's `id` instead; for `key_conflict`, leave that field out |
| 413 | The message is larger than 64 KB | Send less text, or split it into several notes |
| 422 | The message asks for something N8N may never do (`fields` names it) | Remove those fields; see below |
| 429 | More than 60 messages a minute from this workflow, or more than 10 missing or wrong keys from this address in 10 minutes | Wait (the `Retry-After` header says how many seconds) and slow the workflow down, or fix the key |
| 500 | Something went wrong in the CRM; nothing was saved | Retry later; tell an admin if it keeps happening |

Every request is logged in the CRM with the workflow's name, refused ones included.

## 5. Three things N8N can never do

1. **Change how a lead is being worked.** N8N can't change a lead's status, assign or reassign reps, or set or clear do-not-call. Those are people's decisions.
2. **Delete anything.** N8N can't delete, move to Trash or restore anything.
3. **Contact anyone.** N8N can't make the CRM send an email or a text, place a call, or export to JustCall.

A message that even mentions one of these (a field such as `status`, `workTab`, `assignedRep`, `doNotCall`, `delete`, `sendEmail`, `sms`, `call` or `exportToJustCall`, or a `kind` such as `markDoNotCall`) is refused as a whole with **422**, so a misconfigured workflow is noticed rather than half-applied. A note on a do-not-call lead is fine: it is only a note, and the lead stays do not call.
