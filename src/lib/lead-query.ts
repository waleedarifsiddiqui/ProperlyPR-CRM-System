import type { LeadSummary } from "./lead-types";
import { isChoosableStatus } from "./statuses";
import type { LeadStatus } from "./status-values";

/**
 * The list filters, as they live in the URL (?q=&status=&tab=&rep=&due=&batch=&sort=&dir=&page=).
 * Pure: parsed on the server for the query and in the browser for the filter
 * chips, so a link or a saved view reproduces the same list.
 */

export const DUE_FILTERS = ["overdue", "today", "week", "none"] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

export const SORT_KEYS = ["organization", "status", "rep", "tab", "due", "agreed", "updated"] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export const PAGE_SIZE = 50;

/** Download CSV writes at most this many rows (src/server/leads.ts, exportLeadsCsv). */
export const EXPORT_LIMIT = 10_000;

/**
 * What the Download CSV button says: plain "Download CSV", or, when the filter
 * matches more rows than one download holds, how many of them it will have.
 */
export function downloadLabel(downloadable: number, limit: number = EXPORT_LIMIT): string {
  if (downloadable <= limit) return "Download CSV";
  return `Download CSV (first ${limit.toLocaleString("en-US")} of ${downloadable.toLocaleString("en-US")} rows)`;
}

export interface LeadQuery {
  q: string;
  statuses: LeadStatus[];
  workTabs: string[];
  /** User ids, or "unassigned". */
  reps: string[];
  due: DueFilter | null;
  /** One CSV import (import_batches.id): only the organizations it created. */
  batch: string | null;
  sort: SortKey;
  dir: "asc" | "desc";
  page: number;
}

export const EMPTY_QUERY: LeadQuery = {
  q: "",
  statuses: [],
  workTabs: [],
  reps: [],
  due: null,
  batch: null,
  sort: "due",
  dir: "asc",
  page: 1,
};

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function getAll(source: ParamSource, key: string): string[] {
  if (source instanceof URLSearchParams) return source.getAll(key);
  const value = source[key];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function splitValues(values: string[]): string[] {
  return values
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function parseLeadQuery(source: ParamSource): LeadQuery {
  const q = (getAll(source, "q")[0] ?? "").trim().slice(0, 100);
  const statuses = [...new Set(splitValues(getAll(source, "status")).filter(isChoosableStatus))];
  const workTabs = [...new Set(splitValues(getAll(source, "tab")).map((t) => t.slice(0, 80)))].slice(0, 20);
  const reps = [
    ...new Set(splitValues(getAll(source, "rep")).filter((r) => r === "unassigned" || isUuid(r))),
  ].slice(0, 20);
  const dueRaw = getAll(source, "due")[0];
  const due = (DUE_FILTERS as readonly string[]).includes(dueRaw ?? "") ? (dueRaw as DueFilter) : null;
  const batchRaw = getAll(source, "batch")[0];
  const batch = isUuid(batchRaw) ? batchRaw.toLowerCase() : null;
  const sortRaw = getAll(source, "sort")[0];
  const sort = (SORT_KEYS as readonly string[]).includes(sortRaw ?? "")
    ? (sortRaw as SortKey)
    : EMPTY_QUERY.sort;
  const dir = getAll(source, "dir")[0] === "desc" ? "desc" : "asc";
  const pageNumber = Number.parseInt(getAll(source, "page")[0] ?? "1", 10);
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10_000) : 1;
  return { q, statuses, workTabs, reps, due, batch, sort, dir, page };
}

/** The URL form of a query; defaults are left out so URLs stay short. */
export function leadQueryToParams(query: Partial<LeadQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.statuses?.length) params.set("status", query.statuses.join(","));
  if (query.workTabs?.length) params.set("tab", query.workTabs.join(","));
  if (query.reps?.length) params.set("rep", query.reps.join(","));
  if (query.due) params.set("due", query.due);
  if (query.batch) params.set("batch", query.batch);
  if (query.sort && query.sort !== EMPTY_QUERY.sort) params.set("sort", query.sort);
  if (query.dir && query.dir !== EMPTY_QUERY.dir) params.set("dir", query.dir);
  if (query.page && query.page > 1) params.set("page", String(query.page));
  return params;
}

/**
 * The digits to look for in phone numbers when someone searches, or null when
 * the search isn't a phone number. Only a term written like a phone number
 * counts: digits with the usual punctuation ("609 520", "(609) 520-0900",
 * "609.520.0900"), at least three digits. The digits are matched as typed
 * against the stored 10 digits, so a leading country code ("+1 609…") finds
 * nothing, as before unit 1.8. A term with letters in it is a
 * name, so "Route 66 Diner 2" searches names only. (Pulling the digits out of
 * any term used to turn it into "662" and list every lead with 662 in its
 * phone, ahead of the organization being looked for; unit 1.8.) The table,
 * the board, Download CSV and the command palette all search this way.
 */
export function phoneSearchDigits(q: string): string | null {
  if (!/^[\d\s()+.\-/]+$/.test(q)) return null;
  const digits = q.replace(/\D/g, "");
  return digits.length >= 3 ? digits : null;
}

/**
 * Whether a lead matches a query's filters, in the browser. Mirrors the
 * server's filter (src/server/leads.ts) so a lead changed live can join or
 * leave a filtered list before the server's own re-render arrives.
 */
export function matchesQuery(
  lead: Pick<
    LeadSummary,
    | "organizationName"
    | "personName"
    | "workingEmail"
    | "workTab"
    | "phone"
    | "status"
    | "assignedRepId"
    | "dueDate"
    | "importBatchId"
    | "doNotCall"
  > &
    Partial<Pick<LeadSummary, "outreachBlock">>,
  query: LeadQuery,
  today: string,
): boolean {
  if (query.q) {
    const needle = query.q.toLowerCase();
    const digits = phoneSearchDigits(query.q);
    const hay = [lead.organizationName, lead.personName, lead.workingEmail, lead.workTab]
      .filter(Boolean)
      .map((s) => s!.toLowerCase());
    const textHit = hay.some((s) => s.includes(needle));
    const phoneHit = digits !== null && (lead.phone ?? "").includes(digits);
    if (!textHit && !phoneHit) return false;
  }
  if (query.statuses.length && !query.statuses.includes(lead.status)) return false;
  if (query.batch && lead.importBatchId !== query.batch) return false;
  if (query.workTabs.length && !query.workTabs.includes(lead.workTab ?? "")) return false;
  if (query.reps.length) {
    const ok = lead.assignedRepId ? query.reps.includes(lead.assignedRepId) : query.reps.includes("unassigned");
    if (!ok) return false;
  }
  // R06: a stopped contact (do not call, or paused) is in no due filter, whatever its status.
  const stopped = lead.doNotCall || Boolean(lead.outreachBlock);
  switch (query.due) {
    case "overdue":
      // Like Today: closed and do-not-call leads aren't follow-ups, whatever their status.
      return Boolean(
        lead.dueDate &&
          lead.dueDate < today &&
          !stopped &&
          lead.status !== "not_interested" &&
          lead.status !== "do_not_call",
      );
    case "today":
      return lead.dueDate === today && !stopped;
    case "week": {
      if (!lead.dueDate || lead.dueDate < today || stopped) return false;
      const [y, m, d] = today.split("-").map(Number);
      const end = new Date(Date.UTC(y, m - 1, d + 6)).toISOString().slice(0, 10);
      return lead.dueDate <= end;
    }
    case "none":
      return lead.dueDate === null;
    default:
      return true;
  }
}

/** Whether any filter (not sort or page) is set. */
export function hasFilters(query: LeadQuery): boolean {
  return Boolean(
    query.q || query.statuses.length || query.workTabs.length || query.reps.length || query.due || query.batch,
  );
}
