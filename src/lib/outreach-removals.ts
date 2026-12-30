/**
 * Unit 2.12, "Leaving outreach automatically": the words and shapes the
 * screens and the server share (src/server/outreach-removals.ts does the
 * work; docs/architecture.md, "Leaving outreach automatically").
 */

/**
 * Where the CRM takes a lead out of: its JustCall contact, its Instantly
 * campaigns, and (unit 2.16) the JustCall Sales Dialer campaigns it added it to.
 */
export const REMOVAL_TARGETS = ["justcall", "instantly", "sales_dialer"] as const;
export type RemovalTarget = (typeof REMOVAL_TARGETS)[number];

export const REMOVAL_REASONS = ["do_not_call", "paused", "trashed", "do_not_email", "email_not_allowed"] as const;
export type RemovalReason = (typeof REMOVAL_REASONS)[number];

export const REMOVAL_STATUSES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type RemovalStatus = (typeof REMOVAL_STATUSES)[number];

/** Who the timeline names for what the CRM does on its own. */
export const CRM_ACTOR_LABEL = "CRM (automatic)";

/** "Removed from JustCall: marked do not call." */
export const REMOVAL_REASON_TEXT: Record<RemovalReason, string> = {
  do_not_call: "marked do not call",
  paused: "paused (its phone is a do-not-call lead's number)",
  trashed: "moved to Trash",
  do_not_email: "marked do not email",
  email_not_allowed: "Email allowed set to No",
};

export const REMOVAL_TARGET_LABELS: Record<RemovalTarget, string> = {
  justcall: "JustCall",
  instantly: "Instantly",
  sales_dialer: "Sales Dialer",
};

export const REMOVAL_STATUS_LABELS: Record<RemovalStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Not needed",
};

export function removalReasonText(reason: string): string {
  return REMOVAL_REASON_TEXT[reason as RemovalReason] ?? reason;
}

/** The timeline note for a contact the CRM deleted from JustCall. */
export function justCallRemovedNote(reason: string): string {
  return `Removed from JustCall: ${removalReasonText(reason)}.`;
}

/** The words for organizations a kept JustCall contact belongs to: “A” or “A” and “B” or “A”, “B” and 2 more. */
export function sharedWithText(names: string[]): string {
  const quoted = names.slice(0, 2).map((n) => `“${n}”`);
  const more = names.length - quoted.length;
  if (more > 0) return `${quoted.join(", ")} and ${more} more`;
  return quoted.join(" and ");
}

/**
 * The timeline note when the lead's JustCall contact is also another,
 * unblocked lead's (the export reuses a contact with the same number): the
 * CRM unlinks this lead and keeps the contact.
 */
export function justCallKeptNote(reason: string, sharedWith: string[]): string {
  return `Unlinked from JustCall: ${removalReasonText(reason)}. The JustCall contact was not deleted, because ${sharedWithText(sharedWith)} uses it too and is still being called.`;
}

/** The timeline note for a lead the CRM took out of an Instantly campaign. */
export function instantlyRemovedNote(campaignName: string, reason: string): string {
  return `Removed from Instantly campaign “${campaignName}”: ${removalReasonText(reason)}.`;
}

/** Unit 2.16: the timeline note for a lead the CRM took out of a Sales Dialer campaign. */
export function dialerRemovedNote(campaignName: string, reason: string): string {
  return `Removed from Sales Dialer campaign “${campaignName}”: ${removalReasonText(reason)}.`;
}

/**
 * Unit 2.16: the timeline note when another lead with the same number, not
 * blocked, is in the same Sales Dialer campaign (JustCall keeps one contact
 * per number): the CRM stops showing this lead in it and leaves the number there.
 */
export function dialerKeptNote(campaignName: string, reason: string, sharedWith: string[]): string {
  return `No longer shown in Sales Dialer campaign “${campaignName}”: ${removalReasonText(reason)}. The number was left in the campaign, because ${sharedWithText(sharedWith)} has the same number there and is still being called.`;
}

/**
 * The latest removal of a lead from one place, as the record and the
 * slide-over show it next to "JustCall" and "Instantly".
 */
export interface OutreachRemovalView {
  id: string;
  target: RemovalTarget;
  reason: RemovalReason;
  /** `queued` covers `running` too: either way it is being removed. */
  status: "queued" | "done" | "failed";
  /** For `failed`: why, in words. */
  error: string | null;
  /** ISO instant it finished (done or failed). */
  finishedAt: string | null;
  /** For a done Instantly or Sales Dialer removal: the campaigns it left. */
  campaigns: string[];
  /**
   * For a done JustCall removal that kept the contact, or a Sales Dialer
   * removal that left the number in a campaign: the organizations still
   * using it (not blocked). Empty when nothing was kept.
   */
  keptFor: string[];
}

export interface OutreachRemovals {
  justcall: OutreachRemovalView | null;
  instantly: OutreachRemovalView | null;
  /** Unit 2.16: the latest removal from the Sales Dialer campaigns. Optional for views built before it. */
  sales_dialer?: OutreachRemovalView | null;
}

/** One row of Settings → Leaving outreach (admins only). */
export interface OutreachRemovalRow {
  id: string;
  leadId: string;
  organizationId: string;
  organizationName: string;
  /** The lead or its organization is in Trash. */
  inTrash: boolean;
  target: RemovalTarget;
  reason: RemovalReason;
  status: RemovalStatus;
  attempts: number;
  lastError: string | null;
  /** What was done, in words ("Contact 1234 deleted", "Left “Spring outreach”"). */
  summary: string | null;
  requestedByName: string | null;
  /** ISO instants. */
  createdAt: string;
  finishedAt: string | null;
}
