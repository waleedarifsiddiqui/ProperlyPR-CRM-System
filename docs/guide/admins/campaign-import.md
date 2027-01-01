---
title: Import a Sales Dialer campaign's contacts
section: admins
order: 55
screens: /settings/justcall, /sales-dialer
---
Contacts loaded into a JustCall Sales Dialer campaign directly, outside the CRM, aren't in the CRM. Their calls then land on Review. Import the campaign so every number has its lead.

## Steps

1. Open **Settings**, then [JustCall](/settings/justcall).
2. Under **Import a Sales Dialer campaign**, find the campaign and press **Import contacts**.
3. Wait for the **Import result**. It lists each contact as **New lead**, **Already here** or **Skipped**, with the reason. A large campaign can take a few minutes. If it stops part way, press **Continue the import**.
4. Open [Sales Dialer](/sales-dialer) to see the campaign and its leads in the CRM.

## What happens next, by itself

- Each number the CRM doesn't have becomes a New lead, recorded as in the campaign. It goes to the campaign's JustCall agent when exactly one agent is on the campaign and is a CRM user. Otherwise it goes to the next rep in the lead rotation (see [Share out new leads automatically](lead-rotation.md)), and stays unassigned only when nobody is in the rotation.
- A number already in the CRM is left as it is and only recorded as in the campaign.
- A do-not-call number makes no lead, and the CRM takes it out of the campaign.
- Calls waiting on Review whose number now has a lead are attached to it and leave Review.
- Running the import again adds only what's new.

## If something went wrong

- "There are no active Sales Dialer campaigns in JustCall." Start the campaign in JustCall first.
- The new leads are unassigned? The campaign has no single agent in JustCall, and nobody is in the lead rotation. Put reps in the rotation and press **Assign unassigned leads** on [Organizations](/organizations), or assign them by hand.
- The import failed? Nothing half-done is kept for a contact. Press **Import contacts** again.
