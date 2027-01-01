import type { LeadSummary } from "./lead-types";

/**
 * Instantly campaigns in the CRM (unit 2.8): who may see which campaign, the
 * shapes the server sends back for "Add to Instantly campaign" and Settings →
 * Instantly's Campaigns section, and the wording screens use. Pure and safe
 * in the browser; the work is src/server/instantly-campaigns.ts.
 */

/** Leads one "Add to Instantly campaign" may take (the bulk bar and the record send fewer). Like Export. */
export const INSTANTLY_ADD_LIMIT = 200;

/**
 * Who may see a campaign (user decision 2026-12-20: "if a campaign is shared
 * between two reps show them that if not then individual, admins assign it"):
 * admins see every campaign in the workspace; a rep sees exactly the campaigns
 * assigned to them, whether shared (two or more reps) or theirs alone. A
 * campaign with no reps is seen by admins only.
 */
export function canSeeCampaign(viewer: { id: string; role: "admin" | "rep" }, assignedUserIds: readonly string[]): boolean {
  return viewer.role === "admin" || assignedUserIds.includes(viewer.id);
}

/** Instantly's campaign status (the list-campaigns schema's enum), in words. */
export function campaignStatusLabel(status: number | null): string {
  switch (status) {
    case 0:
      return "Draft";
    case 1:
      return "Active";
    case 2:
      return "Paused";
    case 3:
      return "Completed";
    case 4:
      return "Running subsequences";
    case -99:
      return "Account suspended";
    case -1:
      return "Accounts unhealthy";
    case -2:
      return "Bounce protect";
    default:
      return "Unknown status";
  }
}

/** A campaign as the picker shows it. */
export interface CampaignChoice {
  id: string;
  name: string;
  /** Instantly's status in words ("Active", "Paused", ...). */
  statusLabel: string;
  /** Everyone assigned to it, by name (admins see this; reps see who they share it with). */
  assignedNames: string[];
  /** Two or more reps are assigned. */
  shared: boolean;
}

export interface CampaignChoices {
  campaigns: CampaignChoice[];
  /** Why Instantly's list couldn't be read, if it couldn't (then `campaigns` is empty). */
  error: string | null;
  /** The person is an admin (sees every campaign), for the picker's empty message. */
  forAdmin: boolean;
}

/** The picker's message when there is no campaign to choose. */
export function noCampaignsText(forAdmin: boolean): string {
  return forAdmin
    ? "There are no campaigns in Instantly yet. Create one in Instantly, then add leads to it here."
    : "No campaigns are assigned to you yet. An admin assigns them on Settings → Instantly.";
}

/** One campaign on Settings → Instantly, with its reps. */
export interface CampaignAssignmentView {
  id: string;
  name: string;
  statusLabel: string;
  reps: { id: string; name: string }[];
  /** False when the campaign has assigned reps in the CRM but Instantly no longer lists it. */
  inInstantly: boolean;
  /** Unit 2.9: the mailboxes it sends from, as Instantly listed them (absent when not read). */
  mailboxes?: string[];
  /** Unit 2.9: it picks its mailboxes by tag in Instantly. */
  mailboxesByTag?: boolean;
}

/** Unit 2.9: the line Settings → Instantly shows for a campaign's sending mailboxes, or null. */
export function campaignMailboxesText(campaign: Pick<CampaignAssignmentView, "mailboxes" | "mailboxesByTag">): string | null {
  const list = campaign.mailboxes ?? [];
  if (list.length) return `Sends from: ${list.join(", ")}${campaign.mailboxesByTag ? ", and mailboxes chosen by tag" : ""}`;
  if (campaign.mailboxesByTag) return "Sends from mailboxes chosen by tag in Instantly";
  if (campaign.mailboxes) return "No sending mailboxes set in Instantly";
  return null;
}

export interface CampaignAssignments {
  campaigns: CampaignAssignmentView[];
  /** The approved reps an admin may assign. */
  reps: { id: string; name: string }[];
  /** Why Instantly's list couldn't be read, if it couldn't. */
  error: string | null;
}

/**
 * Why a selected lead wasn't added:
 * - `do_not_call`: do not call (done rules all-features 2 and 5, instantly 1).
 * - `paused`: outreach paused, its phone matches a do-not-call lead (unit 2.3c).
 * - `do_not_email`: it unsubscribed or replied "stop" (unit 2.7).
 * - `email_not_allowed`: its "Email allowed" is No.
 * - `address_unsubscribed`: another lead with the same address (in Trash too)
 *   is do not email, or the address unsubscribed when no lead had it.
 * - `address_stopped` (unit 8.6): another lead with the same address may not
 *   be contacted: do not call or paused (in Trash too), or its "Email
 *   allowed" is No. The same address check a new email from the CRM makes.
 * - `no_email`: no working email (the published email is never used).
 * - `not_visible`: another rep's lead, or no longer in the CRM (Trash).
 * - `instantly_blocklist`: Instantly's own block list has the address.
 * - `instantly_invalid`: Instantly says the address isn't valid.
 * - `instantly_error`: Instantly refused or failed; the message says why.
 * - `not_sent`: the run stopped before reaching it (rate limit, bad key, time).
 */
export type InstantlySkipReason =
  | "do_not_call"
  | "paused"
  | "do_not_email"
  | "email_not_allowed"
  | "address_unsubscribed"
  | "address_stopped"
  | "no_email"
  | "not_visible"
  | "instantly_blocklist"
  | "instantly_invalid"
  | "instantly_error"
  | "not_sent";

export const INSTANTLY_SKIP_LABELS: Record<InstantlySkipReason, string> = {
  do_not_call: "Do not call: never added to a campaign",
  paused: "Outreach paused: its phone matches a do-not-call lead (see Review)",
  do_not_email: "Do not email: it unsubscribed",
  email_not_allowed: "Email allowed is No",
  address_unsubscribed: "This address unsubscribed",
  address_stopped: "Its address belongs to a lead the CRM may not contact",
  no_email: "No working email",
  not_visible: "Not yours to add, or no longer in the CRM",
  instantly_blocklist: "On Instantly's block list",
  instantly_invalid: "Instantly says the address isn't valid",
  instantly_error: "Instantly error",
  not_sent: "Not added: the run stopped first",
};

export interface InstantlyAddItem {
  leadId: string;
  /** Null when the person may not see the lead: another rep's name is never sent. */
  organizationName: string | null;
  /** `added`: now in the campaign; `already`: Instantly already had it in that campaign. */
  outcome: "added" | "already" | "skipped";
  reason: InstantlySkipReason | null;
  /** Instantly's error, or why the run stopped, for `instantly_error` and `not_sent`. */
  message: string | null;
}

export interface InstantlyAddResult {
  campaignId: string;
  /** The campaign's name, when the server got as far as reading it. */
  campaignName: string | null;
  /** One per selected lead, in the order selected. */
  items: InstantlyAddItem[];
  added: number;
  already: number;
  skipped: number;
  /** Why the run stopped before the end (a refused key, Instantly's rate limit, time), or null. */
  stopped: string | null;
  /** The added leads as they are now, for the screen to apply at once. */
  leads: LeadSummary[];
  /**
   * Unit 3.17: set in the browser only, when a selection was sent in batches and the run
   * stopped before some of them: how many leads no batch reached (counted in `skipped`;
   * `stopped` says why). Never set by the server.
   */
  notReached?: number;
}

/** "Added 3 to Spring outreach, 1 already there, skipped 2." */
export function describeInstantlyAdd(result: Pick<InstantlyAddResult, "added" | "already" | "skipped" | "campaignName">): string {
  const where = result.campaignName ? `“${result.campaignName}”` : "the campaign";
  const parts: string[] = [];
  if (result.added) parts.push(`Added ${result.added} to ${where}`);
  if (result.already) parts.push(result.added ? `${result.already} already there` : `${result.already} already in ${where}`);
  if (!parts.length) return `Nothing was added to ${where}: skipped ${result.skipped}.`;
  if (result.skipped) parts.push(`skipped ${result.skipped}`);
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The label for a skipped lead, with Instantly's message when there is one. */
export function instantlySkipText(item: Pick<InstantlyAddItem, "reason" | "message">): string {
  if (!item.reason) return "";
  const label = INSTANTLY_SKIP_LABELS[item.reason];
  if ((item.reason === "instantly_error" || item.reason === "not_sent") && item.message) return `${label}: ${item.message}`;
  return label;
}

/** The first line of an `instantly_campaign_add` timeline row's note. */
export function campaignAddLine(campaignName: string, found: boolean): string {
  return found ? `Found in Instantly campaign “${campaignName}”` : `Added to Instantly campaign “${campaignName}”`;
}
