---
title: Handle a possible duplicate
section: reps
order: 137
screens: /review, /organizations
---
When you save an organization, the CRM looks for another one that may be the same: the same email address, the same website, the same EIN, or the same name in the same state. If it finds one, it asks a person to decide. It never merges or deletes anything by itself.

## Steps

1. You get a bell notification, **Review item: Possible duplicate organization**. The item also shows on both records under **Needs review**, and on [Review](/review).
2. Open it. The two organizations sit side by side, **Saved** and **Matched**, with their city and state, domain, working email, rep, status and leads. Chips on top say why they matched, for example **Same website domain**.
3. Press **Open** on either side to look at the full record if you need to.
4. Decide:
   - They are different organizations? Press **Not a duplicate**.
   - They are the same? Tell an admin. Only admins can merge two records into one. The merge keeps everything from both: calls, emails, tasks, notes, files and tags all end up on the one that is kept.

## What happens next, by itself

- After **Not a duplicate**, the item closes and the pair is not raised again, unless a new kind of match appears later (for example the same EIN, when before it was only the name).
- Until someone decides, both records stay as they are, and both keep working normally.
- If either organization goes to Trash, the item leaves Review.

## If something went wrong

- No **Not a duplicate** button, and a line says an admin or the assigned rep decides? The lead belongs to another rep, or you can't see both records. Ask that rep or an admin.
- One side says **An organization assigned to another rep**? It exists, but it isn't yours. An admin can see and open it.
- The same pair came back after you dismissed it? A new match was found. The item says **Marked not a duplicate before** and marks the new reason **(new)**. Check again.
- Phone numbers are not part of this check. A shared phone has its own Review item, **Phone shared with another organization**.
