import type { Tour } from "@/lib/tours";

/**
 * Tours for the record-keeping screens: Review, Do Not Call and Trash (unit
 * 3.35). See src/tours/work.ts for how a step is written.
 */

export const review: Tour = {
  help: "/help/reps/sort-out-review",
  steps: [
    {
      anchor: "page-header",
      title: "Things the CRM couldn't sort out",
      body: "A call whose number is on no lead, a phone number shared with a do-not-call lead, a missing phone, a possible duplicate. Each item says why it is here.",
    },
    {
      anchor: "review-filter",
      title: "Filter by reason",
      body: "Show one kind of item at a time, with how many of each are waiting.",
    },
    {
      anchor: "review-items",
      title: "Fix it, then resolve it",
      body: "Open the record, put it right, then mark the item resolved. Calls can be attached to a lead or turned into a new one.",
    },
    {
      anchor: "review-items",
      title: "Items only admins handle",
      body: "Admins also see calls to do-not-call leads and can merge duplicate organizations from here.",
      admin: true,
    },
  ],
};

export const doNotCall: Tour = {
  help: "/help/reps/do-not-call",
  steps: [
    {
      anchor: "page-header",
      title: "Leads not to contact",
      body: "Everyone marked do not call. The CRM won't call, text or email them, or send them to JustCall, whatever button is pressed.",
    },
    {
      anchor: "dnc-list",
      title: "The list",
      body: "Each lead with why and when it was marked. Reps see their own and unassigned leads.",
    },
    {
      anchor: "dnc-list",
      title: "Clearing the flag",
      body: "Only admins can clear do not call, from a lead's row here. Reps can't lift it, not even by changing the status.",
      admin: true,
    },
  ],
};

export const trash: Tour = {
  help: "/help/reps/trash",
  steps: [
    {
      anchor: "page-header",
      title: "Deleted organizations",
      body: "Nothing in the CRM is deleted for good. An organization moved to Trash waits here with its lead and history.",
    },
    {
      anchor: "trash-list",
      title: "Restore",
      body: "Press Restore to bring an organization back exactly as it was. Reps restore what they moved to Trash themselves; admins can restore any.",
    },
  ],
};
