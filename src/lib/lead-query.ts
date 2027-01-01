import type { LeadSummary } from "./lead-types";
import { isOpenInForecast } from "./forecast";
import { DUE_FILTERS, dueMatches, hasNoNextStep, isLeadState, obligationOf, type DueFilter, type LeadState } from "./obligation";
import { isChoosableStatus, RESTING_STATUSES } from "./statuses";
import { TAG_FILTER_MAX } from "./tags";
import { isLeadSource, type LeadSource } from "./lead-source";
import type { LeadStatus } from "./status-values";
// Unit 8.2: the decision reason filter (`?reason=`).
import { isDecisionReason, type DecisionReason } from "./decision-list";

/**
 * The list filters, as they live in the URL (?q=&status=&state=&rep=&due=&batch=&tag=&source=&sort=&dir=&page=).
 * Pure: parsed on the server for the query and in the browser for the filter
 * chips, so a link or a saved view reproduces the same list.
 */

/**
 * Run 2 (R02): the due filters read the lead's obligation (src/lib/obligation.ts):
 * Overdue, Due today (late work included), Due today or overdue, Due this week, No due date.
 */
export { DUE_FILTERS, type DueFilter };

/**
 * Unit 4.1: "deal" sorts by the deal value, "close" by the expected close date
 * (leads without one last either way).
 *
 * Run 2 (lead-states.md 4): "state" (the lead's derived state) replaced the
 * imported work tab as a sort key; "due" sorts by the obligation's due time.
 */
export const SORT_KEYS = ["organization", "status", "rep", "state", "due", "agreed", "updated", "deal", "close"] as const;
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
  /** Run 2 (lead-states.md 2): the lead's derived state (`?state=never_called,review`). */
  states: LeadState[];
  /**
   * Run 2 (lead-states.md 4): the work tab is no longer a filter. Kept only
   * so older callers still type-check; it is never read or written to the URL.
   */
  workTabs?: string[];
  /** User ids, or "unassigned". */
  reps: string[];
  due: DueFilter | null;
  /** One CSV import (import_batches.id): only the organizations it created. */
  batch: string | null;
  /**
   * Unit 3.4b (done rule duplicates.md 6): tag ids (`?tag=id,id`); a lead
   * with any one of them matches. Optional so older callers still type-check.
   */
  tags?: string[];
  /**
   * Unit 4.3b (done rule lead-source.md 3): lead sources (`?source=csv,referral`);
   * a lead with any one of them matches. Optional so older callers still type-check.
   */
  sources?: LeadSource[];
  /**
   * Unit 4.1: "Has deal value" (`?deal=1`): only leads with a deal value.
   * Optional so older callers still type-check; missing means off.
   */
  hasDeal?: boolean;
  /**
   * Unit 4.4 (the Forecast's links): `?deal=none`, only leads without a deal
   * value; `?forecast=open`, only leads the forecast counts as open
   * (`isOpenInForecast`: not closed, not do-not-call, not Won); `?closeFrom=`
   * and `?closeTo=` (YYYY-MM-DD, inclusive), the expected close date's range;
   * `?close=none`, no expected close date. Optional; missing means off.
   */
  noDeal?: boolean;
  openInForecast?: boolean;
  closeFrom?: string | null;
  closeTo?: string | null;
  closeNone?: boolean;
  /**
   * Unit 4.2 (the Overview's links): `?next=none`, only leads without a next
   * step (`hasNoNextStep`: nothing owed, not in Trash, Closed for now, Won or
   * Never called). Optional; missing means off.
   */
  noNextStep?: boolean;
  // --- Unit 8.2 (rep-workflow-fixes.md section 2) -------------------------------------------
  /**
   * `?reason=attempted`: only leads whose decision reason (why a lead without
   * a next step needs a decision, src/lib/decision-list.ts) is this one:
   * "Previously called · Nothing scheduled" and the others. Optional; missing
   * means off.
   */
  reason?: DecisionReason | null;
  // --- end unit 8.2 ---------------------------------------------------------------------------
  sort: SortKey;
  dir: "asc" | "desc";
  page: number;
}

export const EMPTY_QUERY: LeadQuery = {
  q: "",
  statuses: [],
  states: [],
  reps: [],
  due: null,
  batch: null,
  tags: [],
  sources: [],
  hasDeal: false,
  noDeal: false,
  openInForecast: false,
  closeFrom: null,
  closeTo: null,
  closeNone: false,
  noNextStep: false,
  reason: null,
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

/** Unit 4.4: a real calendar date written YYYY-MM-DD (the expected close date filters). */
function calendarDate(value: string | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? value : null;
}

export function parseLeadQuery(source: ParamSource): LeadQuery {
  const q = (getAll(source, "q")[0] ?? "").trim().slice(0, 100);
  const statuses = [...new Set(splitValues(getAll(source, "status")).filter(isChoosableStatus))];
  const states = [...new Set(splitValues(getAll(source, "state")).filter(isLeadState))];
  const reps = [
    ...new Set(splitValues(getAll(source, "rep")).filter((r) => r === "unassigned" || isUuid(r))),
  ].slice(0, 20);
  const dueRaw = getAll(source, "due")[0];
  const due = (DUE_FILTERS as readonly string[]).includes(dueRaw ?? "") ? (dueRaw as DueFilter) : null;
  const batchRaw = getAll(source, "batch")[0];
  const batch = isUuid(batchRaw) ? batchRaw.toLowerCase() : null;
  const tags = [...new Set(splitValues(getAll(source, "tag")).filter(isUuid).map((t) => t.toLowerCase()))].slice(0, TAG_FILTER_MAX);
  const sources = [...new Set(splitValues(getAll(source, "source")).filter(isLeadSource))];
  const dealRaw = getAll(source, "deal")[0];
  const hasDeal = dealRaw === "1";
  const noDeal = dealRaw === "none";
  const openInForecast = getAll(source, "forecast")[0] === "open";
  const closeNone = getAll(source, "close")[0] === "none";
  const closeFrom = closeNone ? null : calendarDate(getAll(source, "closeFrom")[0]);
  const closeTo = closeNone ? null : calendarDate(getAll(source, "closeTo")[0]);
  const noNextStep = getAll(source, "next")[0] === "none";
  // Unit 8.2: the decision reason.
  const reasonRaw = getAll(source, "reason")[0];
  const reason = isDecisionReason(reasonRaw) ? reasonRaw : null;
  const sortRaw = getAll(source, "sort")[0];
  const sort = (SORT_KEYS as readonly string[]).includes(sortRaw ?? "")
    ? (sortRaw as SortKey)
    : EMPTY_QUERY.sort;
  const dir = getAll(source, "dir")[0] === "desc" ? "desc" : "asc";
  const pageNumber = Number.parseInt(getAll(source, "page")[0] ?? "1", 10);
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10_000) : 1;
  return { q, statuses, states, reps, due, batch, tags, sources, hasDeal, noDeal, openInForecast, closeFrom, closeTo, closeNone, noNextStep, reason, sort, dir, page };
}

/** The URL form of a query; defaults are left out so URLs stay short. */
export function leadQueryToParams(query: Partial<LeadQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.statuses?.length) params.set("status", query.statuses.join(","));
  if (query.states?.length) params.set("state", query.states.join(","));
  if (query.reps?.length) params.set("rep", query.reps.join(","));
  if (query.due) params.set("due", query.due);
  if (query.batch) params.set("batch", query.batch);
  if (query.tags?.length) params.set("tag", query.tags.join(","));
  if (query.sources?.length) params.set("source", query.sources.join(","));
  if (query.hasDeal) params.set("deal", "1");
  else if (query.noDeal) params.set("deal", "none");
  if (query.openInForecast) params.set("forecast", "open");
  if (query.closeNone) params.set("close", "none");
  else {
    if (query.closeFrom) params.set("closeFrom", query.closeFrom);
    if (query.closeTo) params.set("closeTo", query.closeTo);
  }
  if (query.noNextStep) params.set("next", "none");
  // Unit 8.2: the decision reason.
  if (query.reason) params.set("reason", query.reason);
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
    | "phone"
    | "status"
    | "assignedRepId"
    | "importBatchId"
    | "doNotCall"
    | "obligation"
    // Not read since Run 2 (the obligation's due time is): accepted so callers passing a whole summary still fit.
    | "dueDate"
  > &
    Partial<Pick<LeadSummary, "outreachBlock" | "tags" | "dealValueCents" | "expectedCloseDate" | "source">>,
  query: LeadQuery,
  today: string,
  /** R02: Overdue compares the obligation's deadline with this instant (the device's date never matters). */
  now: Date = new Date(),
): boolean {
  if (query.q) {
    const needle = query.q.toLowerCase();
    const digits = phoneSearchDigits(query.q);
    const hay = [lead.organizationName, lead.personName, lead.workingEmail]
      .filter(Boolean)
      .map((s) => s!.toLowerCase());
    const textHit = hay.some((s) => s.includes(needle));
    const phoneHit = digits !== null && (lead.phone ?? "").includes(digits);
    if (!textHit && !phoneHit) return false;
  }
  if (query.statuses.length && !query.statuses.includes(lead.status)) return false;
  if (query.batch && lead.importBatchId !== query.batch) return false;
  // Unit 3.4b: any of the chosen tags (a summary without its tags can't be judged, so it stays).
  if (query.tags?.length && lead.tags && !lead.tags.some((t) => query.tags!.includes(t.id))) return false;
  // Unit 4.3b: any of the chosen sources (a summary without its source can't be judged, so it stays).
  if (query.sources?.length && lead.source && !query.sources.includes(lead.source)) return false;
  // Unit 4.1: "Has deal value".
  if (query.hasDeal && typeof lead.dealValueCents !== "number") return false;
  // Unit 4.4: the Forecast's filters (as `filtersFor` in src/server/leads.ts).
  if (query.noDeal && !query.hasDeal && typeof lead.dealValueCents === "number") return false;
  if (query.openInForecast && !isOpenInForecast(lead)) return false;
  if (query.closeNone && lead.expectedCloseDate) return false;
  if (!query.closeNone && (query.closeFrom || query.closeTo)) {
    const close = lead.expectedCloseDate ?? null;
    if (!close || (query.closeFrom && close < query.closeFrom) || (query.closeTo && close > query.closeTo)) return false;
  }
  const obligation = obligationOf(lead);
  if (query.states.length && !query.states.includes(obligation.state)) return false;
  // Unit 4.2: "No next step" (as `noNextStepWhere` in src/server/obligation.ts).
  if (query.noNextStep && !hasNoNextStep(obligation)) return false;
  // Unit 8.2: the decision reason, as `decisionReasonWhere` (src/server/decision-reason.ts).
  if (query.reason && decisionReasonOf(obligation) !== query.reason) return false;
  if (query.reps.length) {
    const ok = lead.assignedRepId ? query.reps.includes(lead.assignedRepId) : query.reps.includes("unassigned");
    if (!ok) return false;
  }
  // R06: a stopped contact (do not call, or paused) is in no due filter, whatever its status (its
  // obligation is `contact_stop`, with nothing due; checked here too, as the server's filter does).
  const stopped = lead.doNotCall || Boolean(lead.outreachBlock);
  if (stopped && query.due && query.due !== "none") return false;
  // Closed for now and (unit 4.1b) Won are in no due filter either, as on Today (the server's `filtersFor`).
  if (RESTING_STATUSES.includes(lead.status) && query.due && query.due !== "none") return false;
  // Run 2 (R02): the obligation's due time, as the server's `dueWhere` (src/server/obligation.ts).
  return query.due ? dueMatches(query.due, obligation.dueAt, today, now) : true;
}

/** Whether any filter (not sort or page) is set. */
export function hasFilters(query: LeadQuery): boolean {
  return Boolean(
    query.q ||
      query.statuses.length ||
      query.states.length ||
      query.reps.length ||
      query.due ||
      query.batch ||
      query.tags?.length ||
      query.sources?.length ||
      query.hasDeal ||
      query.noDeal ||
      query.openInForecast ||
      query.closeFrom ||
      query.closeTo ||
      query.closeNone ||
      query.noNextStep ||
      query.reason,
  );
}

// --- Unit 8.2 (rep-workflow-fixes.md section 2) ---------------------------------------------

/**
 * A lead's decision reason in the browser, mirroring `decisionReasonSql`
 * (src/server/decision-reason.ts): null unless it has no next step; else its
 * Review reason, or Nurture / Interested with nothing scheduled.
 */
export function decisionReasonOf(obligation: ReturnType<typeof obligationOf>): DecisionReason | null {
  if (!hasNoNextStep(obligation)) return null;
  if (obligation.state === "review") return isDecisionReason(obligation.reviewReason) ? obligation.reviewReason : "unknown";
  if (obligation.state === "nurture") return "nurture";
  if (obligation.state === "interested") return "interested";
  return "unknown";
}
