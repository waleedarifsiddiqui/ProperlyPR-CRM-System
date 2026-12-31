/**
 * "Import a Sales Dialer campaign" on Settings → JustCall (unit 2.17; done
 * rules docs/done/campaign-import.md): the shapes the server sends back and
 * the wording screens use. Pure and safe in the browser; the work is
 * src/server/campaign-import.ts.
 */

/** How long one run may keep reading JustCall before it stops (like Export and Add to Sales Dialer). */
export const CAMPAIGN_IMPORT_TIME_BUDGET_MS = 120_000;

/** Pages of 50 contacts one run reads at most (10,000 contacts); "Continue" goes on from there. */
export const CAMPAIGN_IMPORT_PAGES_PER_RUN = 200;

/** Contacts of each outcome the result lists by name (the counts are always complete). */
export const CAMPAIGN_IMPORT_ITEMS_SHOWN = 300;

/**
 * Why a contact made no lead:
 * - `do_not_call`: its number is a do-not-call lead's (in Trash or not); the
 *   CRM takes the number out of the campaign (done rule 4).
 * - `paused`: its number is a lead's whose outreach is paused (its phone
 *   matches a do-not-call lead, unit 2.3c); taken out of the campaign too.
 * - `no_phone`: no 10-digit US number.
 * - `dialer_dnc`: Sales Dialer itself has the contact on its do-not-call list ("DNCA").
 */
export type CampaignImportSkipReason = "do_not_call" | "paused" | "no_phone" | "dialer_dnc";

export const CAMPAIGN_IMPORT_SKIP_LABELS: Record<CampaignImportSkipReason, string> = {
  do_not_call: "Do not call: no lead made, and the CRM is taking the number out of the campaign",
  paused: "Outreach paused (its phone matches a do-not-call lead): no lead made, and the CRM is taking the number out of the campaign",
  no_phone: "No 10-digit US phone number: no lead made",
  dialer_dnc: "On Sales Dialer's own do-not-call list in JustCall: no lead made",
};

/** One contact of the campaign and what the import did with it. */
export interface CampaignImportItem {
  /** What the contact is called: its company, else its name, else its number. */
  name: string;
  /** Ten digits, or the number as JustCall sent it when it isn't a US one; null when it had none. */
  phone: string | null;
  outcome: "created" | "already" | "skipped";
  reason: CampaignImportSkipReason | null;
  /** For `already`: which organization has the number, and whether this run recorded it in the campaign. */
  note: string | null;
  /** The lead made, or the lead that already had the number (the first, when several). */
  leadId: string | null;
  /** That lead's organization, for the link to its record. */
  organizationId: string | null;
}

export interface CampaignImportResult {
  campaignId: string;
  campaignName: string;
  /** Who the new leads went to (the campaign's one JustCall agent, a CRM user), or null. */
  assignedToName: string | null;
  /** Why new leads went to that person, or why to nobody. */
  assignNote: string;
  /** The page this run started at (0 for a full run, more for "Continue"). */
  startPage: number;
  /** Contacts read from JustCall in this run. */
  read: number;
  created: number;
  already: number;
  skipped: number;
  /** Up to CAMPAIGN_IMPORT_ITEMS_SHOWN of each outcome, in JustCall's order. */
  items: CampaignImportItem[];
  /** Why the run stopped before the end of the campaign, or null when it read every contact. */
  stopped: string | null;
  /** Where "Continue the import" starts, when the run stopped early; null when it reached the end. */
  nextPage: number | null;
  /** The import batch of the leads made (for "View imported"), or null when none were made. */
  batchId: string | null;
  /** Calls on Review whose number now matches a lead, attached to it (done rule 2). */
  callsAttached: number;
  /** More such calls were waiting than one run attaches; the next import goes on. */
  callsMore: boolean;
}

/** "Created 12 leads, 3 already here, skipped 2." */
export function describeCampaignImport(result: Pick<CampaignImportResult, "created" | "already" | "skipped" | "read">): string {
  if (!result.read) return "The campaign has no contacts to import.";
  const lead = (n: number) => `${n} ${n === 1 ? "lead" : "leads"}`;
  const parts = [
    result.created ? `Created ${lead(result.created)}` : "No new leads",
    `${result.already} already here`,
    `skipped ${result.skipped}`,
  ];
  return `${parts.join(", ")}.`;
}

/** The label for a skipped contact. */
export function campaignImportSkipText(item: Pick<CampaignImportItem, "reason">): string {
  return item.reason ? CAMPAIGN_IMPORT_SKIP_LABELS[item.reason] : "";
}

/** The first timeline row of a lead the import made (done rule 1: "Imported from Sales Dialer campaign <name> by <admin>"). */
export function campaignImportedNote(campaignName: string, adminName: string): string {
  return `Imported from Sales Dialer campaign “${campaignName}” by ${adminName}.`;
}
