---
title: Connect Instantly and assign its campaigns
section: admins
order: 60
screens: /settings/instantly
---
Instantly sends the team's email campaigns. Connected to the CRM, it reports every campaign email (sent, opened, replied, bounced, unsubscribed) on the lead's timeline, and reps can add leads to the campaigns you give them.

## Steps

1. Open **Settings**, then [Instantly](/settings/instantly).
2. Under **Webhooks**, press **Connect webhooks**. The card then says **Connected webhooks**.
3. Under **Campaigns**, tick the reps for each campaign and press **Save reps**. A campaign with two or more reps is shared. A campaign with no reps is for admins only.
4. **What each event does** lists how the CRM treats each Instantly event.
5. **Latest deliveries** shows the last 20 events that arrived, refused ones too.

## What happens next, by itself

- Every event goes on the lead's timeline, matched by email address.
- A reply moves the lead to **Email requested**. Instantly's interest labels move it to **Interested**, **Not interested** or **Meeting booked**. The status only ever moves forward, never back.
- An unsubscribe, or a "stop" reply, marks the lead **Do not email** and takes it out of Instantly's campaigns. Calls are still allowed.
- A bounce creates a Review item "email bounced" so someone fixes the address.
- An event for an address that is on no lead creates an admin-only Review item.
- Reps answer Instantly replies from the lead's **Instantly conversation** section. The answer goes from the campaign's own mailbox.

## If something went wrong

- "Instantly isn't set up on this server." The Instantly API key isn't set on the server. Ask whoever runs the deployment.
- "This server doesn't know its public address: set AUTH_URL first." Same: a server setting is missing.
- Events stopped arriving? Check **Latest deliveries**. If nothing new comes in, press **Remove webhook**, then **Connect webhooks** again.
- Only an admin can clear **Do not email**: open the lead and press **Clear do not email**, with a reason.
