import type { LeadSummary } from "./lead-types";

/**
 * Export to JustCall (unit 2.4): the shapes the server sends back and the
 * wording screens use. Pure and safe in the browser; the export itself is
 * src/server/justcall-export.ts.
 */

/** Leads one export may send (the bulk bar and the record send fewer). */
export const JUSTCALL_EXPORT_LIMIT = 200;

/**
 * Why a selected lead wasn't sent:
 * - `do_not_call`: the lead is do not call (done rules 2 and 5).
 * - `paused`: outreach is paused, its phone matches a do-not-call lead (unit 2.3c).
 * - `no_phone`: nothing to call.
 * - `not_visible`: another rep's lead, or no longer in the CRM (Trash).
 * - `justcall_error`: JustCall refused or failed; the message says why.
 * - `not_sent`: the export stopped before reaching it (rate limit, bad key, time).
 */
export type JustCallSkipReason = "do_not_call" | "paused" | "no_phone" | "not_visible" | "justcall_error" | "not_sent";

export const JUSTCALL_SKIP_LABELS: Record<JustCallSkipReason, string> = {
  do_not_call: "Do not call: never sent to JustCall",
  paused: "Outreach paused: its phone matches a do-not-call lead (see Review)",
  no_phone: "No phone number to send",
  not_visible: "Not yours to export, or no longer in the CRM",
  justcall_error: "JustCall error",
  not_sent: "Not sent: the export stopped first",
};

export interface JustCallExportItem {
  leadId: string;
  /** Null when the person may not see the lead: another rep's name is never sent. */
  organizationName: string | null;
  /** `exported`: a new JustCall contact; `updated`: an existing one was updated. */
  outcome: "exported" | "updated" | "skipped";
  reason: JustCallSkipReason | null;
  /** JustCall's error, or why the export stopped, for `justcall_error` and `not_sent`. */
  message: string | null;
}

export interface JustCallExportResult {
  /** One per selected lead, in the order selected. */
  items: JustCallExportItem[];
  exported: number;
  updated: number;
  skipped: number;
  /** Why the export stopped before the end (JustCall's rate limit, a bad key, time), or null. */
  stopped: string | null;
  /** The exported and updated leads as they are now, for the screen to apply at once. */
  leads: LeadSummary[];
  /**
   * Unit 3.17: set in the browser only, when a selection was sent in batches and the run
   * stopped before some of them: how many leads no batch reached (counted in `skipped`;
   * `stopped` says why). Never set by the server.
   */
  notReached?: number;
}

/** "Exported 3 to JustCall, updated 1, skipped 2." */
export function describeJustCallExport(result: Pick<JustCallExportResult, "exported" | "updated" | "skipped">): string {
  const parts: string[] = [];
  if (result.exported) parts.push(`Exported ${result.exported} to JustCall`);
  if (result.updated) parts.push(result.exported ? `updated ${result.updated} already there` : `Updated ${result.updated} already in JustCall`);
  if (!parts.length) return `Nothing was sent to JustCall: skipped ${result.skipped}.`;
  if (result.skipped) parts.push(`skipped ${result.skipped}`);
  return `${parts.join(", ")}.`;
}

/** The label for a skipped lead, with JustCall's message when there is one. */
export function skipText(item: Pick<JustCallExportItem, "reason" | "message">): string {
  if (!item.reason) return "";
  const label = JUSTCALL_SKIP_LABELS[item.reason];
  if (item.reason === "justcall_error" && item.message) return `${label}: ${item.message}`;
  return label;
}
