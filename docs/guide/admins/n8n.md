---
title: Give an N8N workflow a key
section: admins
order: 70
screens: /settings/n8n
---
N8N workflows can push research into the CRM: notes, new organizations, and empty fields filled in. Each workflow needs its own key, which you make on [N8N](/settings/n8n).

## Steps

1. Open **Settings**, then [N8N](/settings/n8n).
2. Press **New key**, type the workflow's name (for example "Prospect research") and press **Create key**.
3. The key is shown once. Press **Copy key** and paste it into the workflow in N8N, as the `Authorization: Bearer` header. How to build a workflow is in the team's N8N guide.
4. **Latest pushes** lists the last 20 requests, refused ones too, with what happened.
5. To stop a workflow, press **Revoke** on its key and confirm. To change a key, revoke it and create a new one.

## What happens next, by itself

- Notes and research signals show on the lead's timeline as "N8N" with the workflow's name.
- New organizations go through the same checks as a CSV import: they start as New, problems become Review items, and the CRM gives each to the next rep in the lead rotation (see [Share out new leads automatically](lead-rotation.md)). A new organization stays unassigned only when nobody is in the rotation.
- A fill only writes fields that are empty. It never overwrites what a rep typed.
- N8N itself can never change a status, choose a rep, touch do not call, delete anything, or call or email anyone. The CRM refuses any push that tries.

## If something went wrong

- Lost the key before copying it? Revoke it and create a new one. The CRM keeps no copy it can show again.
- Pushes are **Refused**? The line in **Latest pushes** says why, for example an unknown key or a field N8N isn't allowed to send.
- A push matched no organization, or several? It's refused. The workflow needs the organization's EIN, or its name and website.
