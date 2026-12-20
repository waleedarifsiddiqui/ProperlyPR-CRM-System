/**
 * Why the CRM won't contact a lead (unit 2.3c). Pure and safe in the browser:
 * the lead summary carries `outreachBlock`, and screens hide the Call and
 * Email links and say why. The server-side refusal that counts is
 * `assertOutreachAllowed` in src/server/outreach.ts.
 *
 * - `do_not_call`: the lead is marked do not call (done rules 2 and 5).
 * - `dnc_phone_review`: the lead's phone is also the number of a do-not-call
 *   lead, and the Review item saying so (`dnc_phone`) is still open (user
 *   decision 2026-12-19: "Prevent outreach until the issue has been
 *   resolved"). It is created when the phone is set to that number, when
 *   the other lead is marked do not call later (unit 2.4b), or when a lead
 *   that is already do not call is given this number (unit 2.4d). Resolving the
 *   item, or marking this lead do not call too, ends it.
 */
export type OutreachBlock = "do_not_call" | "dnc_phone_review";

export function outreachBlock(lead: { doNotCall: boolean; dncPhoneReviewOpen: boolean }): OutreachBlock | null {
  if (lead.doNotCall) return "do_not_call";
  if (lead.dncPhoneReviewOpen) return "dnc_phone_review";
  return null;
}

/** The Review list that holds the items behind `dnc_phone_review`. */
export const DNC_PHONE_REVIEW_HREF = "/review?reason=dnc_phone";

/**
 * `details.source` of a `dnc_phone` item created because another lead with
 * the same phone was marked do not call (unit 2.4b), not because this lead's
 * phone was set.
 */
export const DNC_PROPAGATION_SOURCE = "dnc_propagation";

/**
 * What set off a propagated `dnc_phone` item (`details.cause`):
 * - `mark`: the other lead was just marked do not call (unit 2.4b; items
 *   from before unit 2.4d have no `cause` and mean this);
 * - `phone_change`: the other lead was already do not call and was just given
 *   this lead's number, by an edit, a CSV import or N8N (unit 2.4d).
 */
export type DncPropagationCause = "mark" | "phone_change";

export const OUTREACH_BLOCK_TEXT: Record<OutreachBlock, { title: string; body: string }> = {
  do_not_call: {
    title: "Do not call",
    body: "This lead asked not to be contacted. The CRM won't call, text, email or export it, whatever its status.",
  },
  dnc_phone_review: {
    title: "Outreach paused: phone matches a do-not-call lead, see Review",
    body: "This phone number is also the number of a lead marked do not call. The CRM won't call, text, email or export this lead until someone checks it and marks the Review item resolved.",
  },
};
