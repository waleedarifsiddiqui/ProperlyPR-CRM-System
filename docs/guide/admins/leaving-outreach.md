---
title: Check leads taken out of JustCall and Instantly
section: admins
order: 65
screens: /settings/outreach-removals
---
When a lead becomes do not call, is paused, goes to Trash, or (for Instantly) becomes do not email or "Email allowed" No, the CRM removes it from JustCall and from its Instantly campaigns by itself. [Leaving outreach](/settings/outreach-removals) shows how that went.

## Steps

1. Open **Settings**, then [Leaving outreach](/settings/outreach-removals).
2. **Latest removals** lists the last 50, each with where it was removed from and how it went.
3. For a failed one, press **Retry**. You can also press **Retry** on the lead itself.
4. Once, after this feature first went live, press **Queue removals for existing blocked leads**. It queues every lead that was already blocked before the CRM started removing them by itself.

## What happens next, by itself

- Each removal is tried three times. If it still fails, an admin-only Review item says "Couldn't remove from JustCall or Instantly".
- A removal that works later resolves its Review item.
- The lead's timeline says "Removed from JustCall" or from its campaign, with why.
- A lead queued or removed already isn't queued twice.

## If something went wrong

- A removal stays on **Being removed**? A server restart can leave one waiting. Press **Queue removals for existing blocked leads**: it starts those again too (after 2 minutes).
- Still failing after Retry? Remove the contact in JustCall or Instantly by hand, then mark the Review item resolved.
- The red warning "may still be emailing it" on a lead means the Instantly removal hasn't worked yet. Check this page.
