import type { DialerAddResult } from "./sales-dialer";
import type { InstantlyAddResult } from "./instantly-campaigns";
import type { JustCallExportResult } from "./justcall-export";
import { EXPORT_LIMIT } from "./lead-query";

/**
 * Select all leads that match, across pages (unit 3.17; done rules
 * docs/done/select-all.md). Pure and safe in the browser: the shapes of a
 * selection, how big actions are cut into batches, and how the batches'
 * results add up. The selection itself is resolved on the server
 * (`selectLeadIds` in src/server/leads.ts, the list's own query); each batch
 * goes to `POST /api/leads/bulk`, which calls the same server function as the
 * bulk action's Server Action, and that checks every lead again (role, Trash,
 * do not call).
 */

/** The most one selection holds: the export limit the CRM already has (Download CSV). */
export const SELECTION_LIMIT = EXPORT_LIMIT;

/**
 * Leads per request for each kind of bulk action. Small, so each request
 * finishes in seconds, the progress moves often, and Stop takes effect soon.
 * The providers' own per-request limits (200) and two-minute budgets stay as
 * they are; their batches are smaller still because JustCall's and
 * Instantly's rate limits make each lead slow.
 */
export const BATCH_SIZE = {
  /** Change status, Assign: each lead its own transaction in the CRM. */
  crm: 50,
  /** Move to Trash: organizations, each its own transaction. */
  trash: 50,
  /** Export to JustCall, Add to Instantly, Add to Sales Dialer. */
  provider: 20,
} as const;

/** What `selectLeadIds` sends back: the selection, in the list's order. */
export interface ResolvedSelection {
  leadIds: string[];
  /** Each lead's organization, in the same order as `leadIds`. */
  organizationIds: string[];
  /** Distinct organizations in the selection (Move to Trash counts them). */
  organizationCount: number;
  /** The first three distinct organization names, for the typed DELETE confirmation. */
  firstNames: string[];
  /** How many leads the filter matched when it was resolved (before the cap or the "top N"). */
  matching: number;
}

/**
 * A selection made from the list's query rather than by ticking rows: "all
 * matching", or the top N of the current sort. `key` is the query it was made
 * from (filters and sort, no page); a different query drops it.
 */
export interface QuerySelection extends ResolvedSelection {
  key: string;
  mode: "all" | "top";
  /** For `top`: the number typed (after the cap). */
  requested: number;
}

/** The number box's value as a count to select: a whole number from 1 to `max`, or null. */
export function parseTopCount(raw: string, max: number): number | null {
  const text = raw.trim().replace(/[,\s]/g, "");
  if (!/^\d+$/.test(text)) return null;
  const n = Number.parseInt(text, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(n, Math.max(1, max));
}

/** The cap for "Select all" and the number box: what matches, at most SELECTION_LIMIT. */
export function selectionCap(matching: number): number {
  return Math.min(Math.max(0, matching), SELECTION_LIMIT);
}

/** "Select all 1,234 matching", or "Select the first 10,000 of 12,345 matching" over the cap. */
export function selectAllLabel(matching: number): string {
  if (matching > SELECTION_LIMIT) {
    return `Select the first ${SELECTION_LIMIT.toLocaleString("en-US")} of ${matching.toLocaleString("en-US")} matching`;
  }
  return `Select all ${matching.toLocaleString("en-US")} matching`;
}

/** "1 lead", "1,234 leads". */
export function leadCount(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "lead" : "leads"}`;
}

/** Splits a list into batches of `size`, in order. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += Math.max(1, size)) out.push(items.slice(i, i + Math.max(1, size)));
  return out;
}

/** The distinct organizations of a selection, in its order. */
export function distinctOrganizations(organizationIds: readonly string[]): string[] {
  return [...new Set(organizationIds)];
}

/** Why a run ended before its last batch. */
export function notReachedText(notReached: number, why: string): string {
  return `${leadCount(notReached)} ${notReached === 1 ? "wasn't" : "weren't"} reached: ${why}`;
}

/** "54 do not call, 12 no phone": counts per reason, most first. */
export function countByReason<T>(items: readonly T[], reasonOf: (item: T) => string): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const reason = reasonOf(item);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

/**
 * The batches' results as one. Every provider result has the same counting
 * shape: per-lead `items` (in order), counts, `stopped` and the changed `leads`.
 * `notReached` (set here, never by the server) counts the leads no batch got
 * to because the run stopped (Stop, a stopping error); they are in `skipped`
 * and `stopped` says why, but not in `items`.
 */
export function mergeJustCall(a: JustCallExportResult | null, b: JustCallExportResult): JustCallExportResult {
  if (!a) return b;
  return {
    items: [...a.items, ...b.items],
    exported: a.exported + b.exported,
    updated: a.updated + b.updated,
    skipped: a.skipped + b.skipped,
    stopped: b.stopped ?? a.stopped,
    leads: [...a.leads, ...b.leads],
    notReached: (a.notReached ?? 0) + (b.notReached ?? 0),
  };
}

export function mergeInstantly(a: InstantlyAddResult | null, b: InstantlyAddResult): InstantlyAddResult {
  if (!a) return b;
  return {
    campaignId: b.campaignId || a.campaignId,
    campaignName: b.campaignName ?? a.campaignName,
    items: [...a.items, ...b.items],
    added: a.added + b.added,
    already: a.already + b.already,
    skipped: a.skipped + b.skipped,
    stopped: b.stopped ?? a.stopped,
    leads: [...a.leads, ...b.leads],
    notReached: (a.notReached ?? 0) + (b.notReached ?? 0),
  };
}

export function mergeDialer(a: DialerAddResult | null, b: DialerAddResult): DialerAddResult {
  if (!a) return b;
  const creation = b.creation?.created ? b.creation : (a.creation ?? b.creation);
  return {
    campaignId: b.campaignId || a.campaignId,
    campaignName: b.campaignName ?? a.campaignName,
    items: [...a.items, ...b.items],
    added: a.added + b.added,
    already: a.already + b.already,
    skipped: a.skipped + b.skipped,
    exported: a.exported + b.exported,
    stopped: b.stopped ?? a.stopped,
    leads: [...a.leads, ...b.leads],
    ...(creation ? { creation } : {}),
    ...(a.forAdmin !== undefined || b.forAdmin !== undefined ? { forAdmin: b.forAdmin ?? a.forAdmin } : {}),
    notReached: (a.notReached ?? 0) + (b.notReached ?? 0),
  };
}

/**
 * Adds the leads no batch reached to a provider result: counted as skipped,
 * with `stopped` saying why (kept when a batch already said why it stopped).
 */
export function withNotReached<R extends { skipped: number; stopped: string | null; notReached?: number }>(
  result: R,
  notReached: number,
  why: string,
): R {
  if (notReached <= 0) return result;
  const line = notReachedText(notReached, why);
  return {
    ...result,
    skipped: result.skipped + notReached,
    notReached: (result.notReached ?? 0) + notReached,
    stopped: result.stopped && result.stopped !== why ? `${result.stopped} ${line}` : line,
  };
}

/** What a finished bulk run of the CRM's own actions (status, assign, Trash, CSV) shows above the table. */
export interface BulkSummary {
  /** Which action, for the panel's label: "Change status", "Assign", "Move to Trash", "Download CSV". */
  action: string;
  message: string;
  /** Skipped (or not reached), by reason. */
  reasons: { reason: string; count: number }[];
  tone: "done" | "error";
}

/** The status change's refusal, in the panel's words (the server's messages are about one lead). */
export function statusRefusalReason(message: string): string {
  if (/no longer exists|isn't yours to see/i.test(message)) return "In Trash, or no longer yours to see";
  if (/another rep/i.test(message)) return "Assigned to another rep";
  return message;
}

/** Move to Trash's refusal, in the panel's words ("X is already in Trash." names the organization). */
export function trashRefusalReason(message: string): string {
  if (/is already in Trash\.?$/i.test(message)) return "Already in Trash";
  if (/no longer exists|isn't yours to see|not found/i.test(message)) return "No longer in the CRM, or not yours to see";
  if (/another rep/i.test(message)) return "Assigned to another rep";
  return message;
}

/**
 * One batch of a bulk action, as the bulk bar sends it to `POST /api/leads/bulk`
 * (a Route Handler, not a Server Action: Server Actions from a tab run one at a
 * time and hold up its navigations until the queue is empty, so a long run of
 * them would freeze paging and links; plain requests don't). Each runs the same
 * server function as the action it stands for, with the same checks.
 */
export type BulkBatchRequest =
  | { action: "status"; leadIds: string[]; toStatus: string }
  | { action: "assign"; leadIds: string[]; repId: string | null }
  | { action: "trash"; organizationIds: string[]; confirmation: string }
  | { action: "restore"; organizationIds: string[] }
  | { action: "justcall"; leadIds: string[] }
  | { action: "instantly"; leadIds: string[]; campaignId: string }
  | { action: "dialer"; leadIds: string[]; campaignId: string }
  | { action: "dialer_create"; leadIds: string[]; name: string };

/** The most ids one batch request may carry (every provider's per-request limit). */
export const BATCH_REQUEST_MAX = 200;
