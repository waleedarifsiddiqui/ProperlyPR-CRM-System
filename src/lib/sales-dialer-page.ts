import { missedCallLabel } from "./calls";
import { formatPhone, normalizePhone } from "./phone";
import type { LeadStatus } from "./status-values";

/**
 * The Sales Dialer page (unit 2.18; done rules docs/done/sales-dialer-page.md
 * 1–4): the shapes the server sends to the browser, the campaign in the URL,
 * and the wording. Pure and safe in the browser; the queries are in
 * src/server/sales-dialer-page.ts. Everything here comes from the CRM's own
 * records (`lead_dialer_campaigns`, `calls`); nothing is read from JustCall.
 */

/** Leads shown per part of an open campaign (in it now; removed), newest first. */
export const DIALER_PAGE_LEAD_LIMIT = 500;

/** Why a lead left a campaign, as unit 2.12's runner records it (`lead_dialer_campaigns.removed_reason`). */
export const DIALER_REMOVED_REASONS = ["do_not_call", "paused", "trashed"] as const;
export type DialerRemovedReason = (typeof DIALER_REMOVED_REASONS)[number];

/** Short labels for the removal reasons (the counts and the Removed list). */
export const DIALER_REMOVED_LABELS: Record<DialerRemovedReason, string> = {
  do_not_call: "Do not call",
  paused: "Outreach paused",
  trashed: "Moved to Trash",
};

/** How many leads left a campaign, by reason. `other` holds a reason this page doesn't know (none today). */
export interface DialerRemovedCounts {
  doNotCall: number;
  paused: number;
  trashed: number;
  other: number;
}

/** One campaign on the list. Counts are over the leads the person may see on this page. */
export interface DialerCampaignSummary {
  /** JustCall's campaign id, as the CRM stores it (digits). */
  id: string;
  /** The name JustCall gave it when a lead was last added. */
  name: string;
  /** Leads with an open row: in the campaign now, as far as the CRM knows. */
  inNow: number;
  /** Leads the CRM took out (no open row left), by the reason of their latest removal. */
  removed: DialerRemovedCounts;
  /** When a lead was last added (ISO); null for a campaign the CRM created that has no lead yet (unit 3.24). */
  lastAddedAt: string | null;
}

/** The newest call on a lead (from `calls`, newest by start time). */
export interface DialerLastCall {
  /** The disposition set in JustCall, or "Missed" and why, or "No disposition". */
  outcome: string;
  /** When it started (ISO), or when the CRM first heard of it. */
  at: string;
}

/** One lead in an open campaign. */
export interface DialerCampaignLead {
  leadId: string;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  /** The numbers the CRM put in the campaign for this lead (`+1` and ten digits), usually one. */
  phones: string[];
  status: LeadStatus;
  doNotCall: boolean;
  /** The lead or its organization is in Trash: it can't be opened from here. */
  inTrash: boolean;
  /** Who added it (the latest add), or null when the person is gone or wasn't recorded. */
  addedBy: string | null;
  addedAt: string;
  /** Set for a lead the CRM took out of the campaign. */
  removedAt: string | null;
  removedReason: string | null;
  lastCall: DialerLastCall | null;
}

/** An open campaign: its counts and its leads, in it now and removed. */
export interface DialerCampaignDetail {
  campaign: DialerCampaignSummary;
  inNow: DialerCampaignLead[];
  removed: DialerCampaignLead[];
  /** The most shown in each part (`DIALER_PAGE_LEAD_LIMIT`). */
  limit: number;
}

export interface DialerCampaignList {
  campaigns: DialerCampaignSummary[];
  /** The person is an admin (sees every campaign and every lead), for the wording. */
  forAdmin: boolean;
}

/** The open campaign in the URL (`?campaign=`): JustCall's ids are numbers. Anything else is ignored. */
export function parseDialerCampaignParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = (raw ?? "").trim();
  return /^\d{1,20}$/.test(id) ? id : null;
}

export function dialerCampaignHref(campaignId: string | null): string {
  return campaignId ? `/sales-dialer?campaign=${encodeURIComponent(campaignId)}` : "/sales-dialer";
}

export function totalRemoved(counts: DialerRemovedCounts): number {
  return counts.doNotCall + counts.paused + counts.trashed + counts.other;
}

/** Sorts a stored reason into the counts' buckets. */
export function removedBucket(reason: string | null): keyof DialerRemovedCounts {
  switch (reason) {
    case "do_not_call":
      return "doNotCall";
    case "paused":
      return "paused";
    case "trashed":
      return "trashed";
    default:
      return "other";
  }
}

/** "Do not call", "Outreach paused", "Moved to Trash", or the stored reason as written. */
export function dialerRemovedLabel(reason: string | null): string {
  if (reason && (DIALER_REMOVED_REASONS as readonly string[]).includes(reason)) return DIALER_REMOVED_LABELS[reason as DialerRemovedReason];
  return reason?.trim() ? reason.trim() : "Reason not recorded";
}

/** "None", or "3: 2 do not call, 1 moved to Trash" (the parts in a fixed order, zeros left out). */
export function removedSummary(counts: DialerRemovedCounts): string {
  const total = totalRemoved(counts);
  if (total === 0) return "None";
  const parts = [
    counts.doNotCall ? `${counts.doNotCall} do not call` : null,
    counts.paused ? `${counts.paused} outreach paused` : null,
    counts.trashed ? `${counts.trashed} moved to Trash` : null,
    counts.other ? `${counts.other} other` : null,
  ].filter((p): p is string => p !== null);
  return `${total}: ${parts.join(", ")}`;
}

/** The number as stored in the campaign ("+16095550100") shown as "(609) 555-0100". */
export function dialerPhoneLabel(phone: string): string {
  return formatPhone(normalizePhone(phone) ?? phone);
}

/** What the newest call came to: its disposition, else "Missed" (and why), else "No disposition". */
export function callOutcome(call: {
  disposition: string | null;
  missed: boolean;
  callType: string | null;
  missedReason: string | null;
}): string {
  const disposition = call.disposition?.trim();
  if (disposition) return disposition;
  if (call.missed) {
    const why = missedCallLabel(call.callType, call.missedReason);
    return why ? `Missed · ${why}` : "Missed";
  }
  return "No disposition";
}
