---
title: Edit a lead's details and take a lead
section: reps
order: 110
screens: /organizations
---
Keep the lead's phone, email and contact right, so the CRM can call and email the right person. You can edit your own leads and unassigned ones.

## Steps

1. Open the lead and press **Edit details**.
2. Change what you need: the organization's name and address, the person's name and role, **Phone**, **Working email** and the rest. Press **Save changes**. The person, role, phone and working email are the primary contact's. To add or change other people, use the **Contacts** list: see [Contacts on a lead](contacts-on-a-lead.md).
3. Found the email on their website? It shows as **Published email**. If they confirm it, press **Use as working email**.
4. Under **Work**, **Edit work details** lets you write a **Next step**, a **Due date** and an **Agreed time (ET)** by hand. Normally the follow-up sets these for you.
5. The lead has no rep? The **Rep** row says **Unassigned**. Press **Assign to me** to make it yours.
6. **Source**, under **Work** on the full record (under the name in the lead panel), says where the lead came from, for example **CSV: organizations.csv** or **Referral:** and a name. The CRM sets it. In **Edit details** only admins can change it: they pick the **Source** and fill in **Source detail (optional)** (**Referred by** for a referral), then press **Save changes**. Everyone else sees it there read-only.

## What happens next, by itself

- Every change is saved on the lead's timeline with your name. A change to the person, phone or working email updates the primary contact too. An admin's correction of the source shows as "Source changed from … to … by" and their name, or "Source detail changed (…) by" and their name when only the detail changed.
- A new phone number is checked against the rest of the CRM. If it matches another organization or a do-not-call lead, a Review item is created. A match with a do-not-call lead pauses outreach to this lead until someone sorts it out.
- A lead you take shows on your Today and in your lists at once.

## If something went wrong

- "Phone must be a 10-digit US number." The CRM only takes US numbers, like (609) 555-0100. Check the digits.
- You can't press **Edit details**? The lead belongs to another rep. Only they or an admin can change it.
- You want to give the lead to someone else? Only admins and reps with permission to assign can. Ask an admin.
- The **Source** is wrong? Ask an admin to correct it. **CSV import**, **N8N** or **Campaign import** without a name means someone else imported it: only admins and the person who imported a file see its name.
- Outreach got paused after you changed the phone? See [Sort out a Review item](sort-out-review.md).
