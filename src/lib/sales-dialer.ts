import type { LeadSummary } from "./lead-types";
import { emailKey, signInEmailsOf } from "./user-emails";

/**
 * "Add to Sales Dialer" (unit 2.16; done rules docs/done/sales-dialer.md):
 * who is offered which JustCall Sales Dialer campaign, the shapes the server
 * sends back, and the wording screens use. Pure and safe in the browser; the
 * work is src/server/sales-dialer.ts.
 */

/** Leads one "Add to Sales Dialer" may take (the bulk bar and the record send fewer). Like Export. */
export const SALES_DIALER_ADD_LIMIT = 200;

/** How long the server keeps JustCall's campaign list before reading it again. */
export const DIALER_CAMPAIGN_CACHE_MS = 60_000;

/** A rep whose email matches no JustCall agent of an active campaign (done rule 2, the user's words). */
export const NO_DIALER_CAMPAIGNS_FOR_REP = "No Sales Dialer campaigns are assigned to you in JustCall";
export const NO_DIALER_CAMPAIGNS_FOR_ADMIN = "There are no active Sales Dialer campaigns in JustCall.";

/** JustCall's status for a campaign still dialling ("active" in its filter). */
export function isActiveDialerCampaign(status: string | null): boolean {
  return (status ?? "").trim().toLowerCase() === "remaining";
}

/** Emails compared as JustCall and the CRM's sign-in may write them: trimmed, any case. */
export function emailMatchKey(email: string | null | undefined): string {
  return emailKey(email);
}

/**
 * Who is offered a campaign (done rule 2, "Their JustCall campaigns"): an
 * admin every active campaign; a rep the active campaigns JustCall lists as
 * assigned to them, matched by email (each person's JustCall login equals
 * their CRM sign-in, decided 2026-12-19; since unit 3.31 any of the person's
 * sign-in emails, `viewer.emails`). Nothing is mapped in the CRM.
 */
export function canUseDialerCampaign(
  viewer: { role: "admin" | "rep"; email: string; emails?: readonly string[] | null },
  campaign: { status: string | null; agentEmails: readonly string[] },
): boolean {
  if (!isActiveDialerCampaign(campaign.status)) return false;
  if (viewer.role === "admin") return true;
  const mine = signInEmailsOf(viewer);
  return mine.length > 0 && campaign.agentEmails.some((e) => mine.includes(emailMatchKey(e)));
}

/** A campaign as the picker shows it. */
export interface DialerCampaignChoice {
  id: string;
  name: string;
  /** The agents JustCall assigns it to, by name (or email when JustCall has no name). */
  agentNames: string[];
}

export interface DialerCampaignChoices {
  campaigns: DialerCampaignChoice[];
  /** Why JustCall's list couldn't be read, if it couldn't (then `campaigns` is empty). */
  error: string | null;
  /** The person is an admin (sees every active campaign), for the empty message. */
  forAdmin: boolean;
}

export function noDialerCampaignsText(forAdmin: boolean): string {
  return forAdmin ? NO_DIALER_CAMPAIGNS_FOR_ADMIN : NO_DIALER_CAMPAIGNS_FOR_REP;
}

/**
 * Why a selected lead wasn't added:
 * - `do_not_call`: do not call (done rules all-features 2 and 5, sales-dialer 3).
 * - `paused`: outreach paused, its phone matches a do-not-call lead (unit 2.3c).
 * - `trashed`: in Trash (also when its organization is).
 * - `no_phone`: no phone number.
 * - `not_visible`: another rep's lead, or no longer in the CRM.
 * - `justcall_error`: JustCall refused or failed (the export or the add); the message says which.
 * - `not_sent`: the run stopped before reaching it (rate limit, bad key, time, the campaign gone).
 */
export type DialerSkipReason = "do_not_call" | "paused" | "trashed" | "no_phone" | "not_visible" | "justcall_error" | "not_sent";

export const DIALER_SKIP_LABELS: Record<DialerSkipReason, string> = {
  do_not_call: "Do not call: never added to the Sales Dialer",
  paused: "Outreach paused: its phone matches a do-not-call lead (see Review)",
  trashed: "In Trash: never added to the Sales Dialer",
  no_phone: "No phone number",
  not_visible: "Not yours to add, or no longer in the CRM",
  justcall_error: "JustCall error",
  not_sent: "Not added: the run stopped first",
};

export interface DialerAddItem {
  leadId: string;
  /** Null when the person may not see the lead: another rep's name is never sent. */
  organizationName: string | null;
  /** `added`: now in the campaign; `already`: JustCall already had its number in that campaign. */
  outcome: "added" | "already" | "skipped";
  reason: DialerSkipReason | null;
  /** JustCall's error, or why the run stopped, for `justcall_error` and `not_sent`. */
  message: string | null;
  /** It wasn't in JustCall, so this run exported it first (done rule 1). */
  exported: boolean;
}

export interface DialerAddResult {
  campaignId: string;
  /** The campaign's name, when the server got as far as finding it. */
  campaignName: string | null;
  /** One per selected lead, in the order selected. */
  items: DialerAddItem[];
  added: number;
  already: number;
  skipped: number;
  /** How many were exported to JustCall first (whether or not the add then worked). */
  exported: number;
  /** Why the run stopped before the end (a refused key, JustCall's rate limit, time), or null. */
  stopped: string | null;
  /** The changed leads as they are now, for the screen to apply at once. */
  leads: LeadSummary[];
}

/** "Added 3 to “Spring calls”, 1 already there, skipped 2." */
export function describeDialerAdd(result: Pick<DialerAddResult, "added" | "already" | "skipped" | "campaignName">): string {
  const where = result.campaignName ? `“${result.campaignName}”` : "the campaign";
  const parts: string[] = [];
  if (result.added) parts.push(`Added ${result.added} to ${where}`);
  if (result.already) parts.push(result.added ? `${result.already} already there` : `${result.already} already in ${where}`);
  if (!parts.length) return `Nothing was added to ${where}: skipped ${result.skipped}.`;
  if (result.skipped) parts.push(`skipped ${result.skipped}`);
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The label for a skipped lead, with JustCall's message when there is one. */
export function dialerSkipText(item: Pick<DialerAddItem, "reason" | "message">): string {
  if (!item.reason) return "";
  const label = DIALER_SKIP_LABELS[item.reason];
  if ((item.reason === "justcall_error" || item.reason === "not_sent") && item.message) return `${label}: ${item.message}`;
  return label;
}

/** The first line of a `dialer_campaign_added` timeline row's note ("… by <rep>" is added on screen). */
export function dialerCampaignAddLine(campaignName: string, found: boolean): string {
  return found ? `Found in Sales Dialer campaign “${campaignName}”` : `Added to Sales Dialer campaign “${campaignName}”`;
}

/** "In Sales Dialer campaign X since …" on the record's and the slide-over's JustCall row. */
export interface DialerCampaignView {
  campaignId: string;
  campaignName: string;
  /** ISO instant. */
  addedAt: string;
  addedByName: string | null;
}
