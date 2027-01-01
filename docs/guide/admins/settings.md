---
title: Settings as a whole
section: admins
order: 10
screens: /settings
---
[Settings](/settings) is where admins run the CRM: people, connections to Google, JustCall, Instantly and N8N, the follow-up rules and the email signature. Reps see only their own account there. This page is a map; each part has its own help page.

## Steps

1. Open [Settings](/settings). The cards at the top open their own pages:
   - **Users**: approve and manage people. See [Approve people and manage the team](users.md).
   - **N8N**: keys for research workflows. See [Give an N8N workflow a key](n8n.md).
   - **API keys** and **Webhooks**: let other tools read the CRM and hear about changes. See [Let other tools read the CRM: API keys and webhooks](api-and-webhooks.md).
   - **Instantly**: email campaign events and campaign reps. See [Connect Instantly and assign its campaigns](instantly.md).
   - **JustCall**: import a Sales Dialer campaign. See [Import a Sales Dialer campaign's contacts](campaign-import.md).
   - **Leaving outreach**: leads taken out of JustCall and Instantly. See [Check leads taken out of JustCall and Instantly](leaving-outreach.md).
2. Below them, in order:
   - **Sending email** and **Company meetings calendar**: see [Connect the shared mailbox and the company calendar](mailbox-and-calendar.md).
   - **Scheduled jobs** and **Daily digest**: see [The daily digest and the scheduled jobs](digest-and-jobs.md).
   - **Full export**: every table as CSV files in one zip. See [Download everything in the CRM (full export)](full-export.md).
   - **Follow-up times** and **Follow-up email templates**: see [Change the follow-up times and email templates](follow-up-settings.md).
   - **Company phone** and **Email signature**: see [Set the email signature and company phone](signature-and-phone.md).
   - **Your details**: your own phone number.
   - **Workflow rules**: "when … then …" rules the CRM follows by itself. See [Make a workflow rule](workflow-rules.md).
   - **Calls and emails from the dock**: everyone's calls and emails from the dock to numbers and addresses that are on no lead.

## What happens next, by itself

- Changes take effect at once for the whole team.
- Every setting is checked on the server: a rep can't change any of them, even by a direct link.
- Times on Settings are US Eastern, like everywhere else.

## If something went wrong

- A card says something "isn't set up on this server"? A server setting (an API key or address) is missing. Ask whoever runs the deployment.
- Nobody can send email or book meetings? Check **Sending email** and **Company meetings calendar** first.
- The number on **Settings** in the menu is people waiting for approval. Open **Users**.
