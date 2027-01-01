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

/**
 * R06 (done rules second-walkthrough-runs.md, Run 1): the lead's contact
 * stop, the one state the record and the slide-over show ("Contact stopped:
 * <reason>", with who and when). The stored restriction is what counts for
 * actions, lists and dispatch; a status edit never clears it, and only an
 * admin can (Do Not Call page, or "Clear do not email"), with a timeline row.
 *
 * The app's two kinds stay as they are (R06: "preserve that; do not add the
 * distinction"):
 *  - `do_not_call` and `dnc_phone_review` stop every channel: no call, text,
 *    email, JustCall export or Sales Dialer;
 *  - `do_not_email` (unsubscribed, a "stop" reply, or marked by a person)
 *    stops email only: the CRM won't email it or add it to a campaign, and
 *    calls are still allowed.
 */
export type ContactStopKind = OutreachBlock | "do_not_email";

export interface ContactStop {
  kind: ContactStopKind;
  /** What was typed or recorded when it was set ("Asked us not to call", "unsubscribed"); null when nothing was. */
  reason: string | null;
  /** Who set it: a person's name, "Import", "JustCall", "Instantly", or null when the CRM has no record of it. */
  byName: string | null;
  /** ISO instant it was set, or null when the CRM has no record of it. */
  at: string | null;
  /** An all-channel stop on a lead that is also do not email (shown as one extra line). */
  alsoDoNotEmail: boolean;
  /**
   * Unit 3.10 (done rule several-contacts.md 6): for do not call, the contact
   * who asked ("Jane Doe (Owner)"), when one was picked; do not call still
   * blocks every contact of the lead. Null otherwise.
   */
  askedBy?: string | null;
}

/** The stop's kind for a lead, strongest first; null when nothing stops contacting it. */
export function contactStopKind(lead: {
  doNotCall?: boolean;
  outreachBlock: OutreachBlock | null;
  doNotEmail?: boolean;
}): ContactStopKind | null {
  if (lead.doNotCall) return "do_not_call";
  if (lead.outreachBlock) return lead.outreachBlock;
  if (lead.doNotEmail) return "do_not_email";
  return null;
}

/** Whether every channel is stopped (do not call, or paused by a do-not-call phone match). */
export function stopsEveryChannel(kind: ContactStopKind | null): kind is OutreachBlock {
  return kind === "do_not_call" || kind === "dnc_phone_review";
}

export const CONTACT_STOP_TEXT: Record<ContactStopKind, { title: string; body: string; release: string }> = {
  do_not_call: {
    title: "Contact stopped: Do not call",
    body: "The CRM won't call, text, email, export it to JustCall or add it to the Sales Dialer, whatever its status. It is out of Today, Due today, Overdue, Nurture and Emails due, and no follow-up runs.",
    release: "A status change never clears it. Only an admin can, on the Do Not Call page, with a reason kept on the timeline.",
  },
  dnc_phone_review: {
    title: "Contact stopped: phone matches a do-not-call lead",
    body: "This phone number is also the number of a lead marked do not call. The CRM won't call, text, email, export or dial this lead, and it is out of every work list, until someone checks it and marks the Review item resolved.",
    release: "A status change never clears it. Resolving the Review item does.",
  },
  do_not_email: {
    title: "Contact stopped: Do not email",
    body: "The CRM won't email it or add it to an email campaign, and its email steps are out of Today and Emails due. Calls are still allowed.",
    release: "A status change never clears it. Only an admin can, with a reason kept on the timeline.",
  },
};

/** "Marked by Sehar on Dec 31, 2026, 3:12 PM ET" without the date formatting (the screen adds it). */
export function contactStopActor(stop: Pick<ContactStop, "kind" | "byName">): string {
  const verb = stop.kind === "dnc_phone_review" ? "Paused" : "Marked";
  return stop.byName ? `${verb} by ${stop.byName}` : verb;
}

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
