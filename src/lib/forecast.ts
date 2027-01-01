import { DEFAULT_STATUS_PROBABILITIES, forecastValue, formatUsd, WON_STATUSES, type DealLead } from "./deal";
import type { LeadStatus } from "./status-values";
import { addDays } from "./time";

/**
 * Forecast (unit 4.4; done rules docs/done/reporting.md 4, 6, 10 and 17).
 * Pure and browser-safe: the months, the page's URL, the links to the
 * Organizations list and the CSV's money format. The numbers themselves are
 * added up on the server (src/server/forecast.ts) from `forecastValue`
 * (src/lib/deal.ts), the one place the probability rule lives.
 *
 * - **Months** are US Eastern calendar months: this month (from Eastern
 *   "today") and the next two. A lead's month is its expected close date's
 *   month (a calendar date, so no time zone applies to it).
 * - **Open** (in the forecast): `forecastValue` counts the lead (not Not
 *   interested, Closed for now, Do not call, the do-not-call flag or Trash)
 *   and it isn't Won (Won is counted in "Won so far" instead).
 * - **Weighted total**: Σ `forecastValue(...).weighted` over the open leads
 *   with a value whose expected close date is in the month. **Best case**:
 *   Σ their full value. **Won so far**: Σ the value of leads moved to a Won
 *   status (`WON_STATUSES`, the status `won` since unit 4.1b) during the month
 *   (Eastern) and still Won; null ("—") for months still to come (and for
 *   every month if that set were ever empty).
 * - **Undated**: open leads with a value and no expected close date, listed
 *   apart and in no total. Leads without a value are in no number at all.
 */

export interface ForecastMonth {
  /** "2027-01" */
  key: string;
  /** "January 2027" */
  label: string;
  /** First and last calendar day, YYYY-MM-DD. */
  from: string;
  to: string;
  /** Whether the month is still to come (nothing can have been won in it yet). */
  future: boolean;
}

/** How many months the forecast shows: this month and the next two (rule 10). */
export const FORECAST_MONTHS = 3;

/** The inline lead lists stop at this many rows; "See all" opens the filtered list. */
export const FORECAST_LIST_LIMIT = 50;

const monthFormatter = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" });

const pad = (n: number) => String(n).padStart(2, "0");

/** "January 2027" for "2027-01". */
export function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return monthFormatter.format(new Date(Date.UTC(y, m - 1, 1)));
}

/** The month `offset` months after the month of `date` (YYYY-MM-DD), as "YYYY-MM". */
function monthKeyAfter(date: string, offset: number): string {
  const [y, m] = date.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offset, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** This month and the next two, from Eastern `today` (YYYY-MM-DD). */
export function forecastMonths(today: string): ForecastMonth[] {
  return Array.from({ length: FORECAST_MONTHS }, (_, i) => {
    const key = monthKeyAfter(today, i);
    const from = `${key}-01`;
    const to = addDays(`${monthKeyAfter(today, i + 1)}-01`, -1);
    return { key, label: monthLabel(key), from, to, future: i > 0 };
  });
}

/** The month (YYYY-MM) of a calendar date, or null for none. */
export function monthOf(date: string | null | undefined): string | null {
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(0, 7) : null;
}

/**
 * Whether the forecast counts this lead as open: `forecastValue` counts it
 * and it isn't Won. The probabilities don't change whether a lead counts, so
 * the defaults are passed. The Organizations list's `?forecast=open` filter
 * mirrors this in the browser (src/lib/lead-query.ts) and in SQL
 * (`openInForecastWhere`, src/server/leads.ts).
 */
export function isOpenInForecast(lead: Pick<DealLead, "status" | "doNotCall" | "deletedAt">): boolean {
  return forecastValue({ ...lead, dealValueCents: null }, DEFAULT_STATUS_PROBABILITIES).countsInForecast && !WON_STATUSES.has(lead.status);
}

/** Whether the CRM has a Won status (`WON_STATUSES` is `{won}` since unit 4.1b; this guards an empty set). */
export function hasWonStatus(): boolean {
  return WON_STATUSES.size > 0;
}

// --- Numbers --------------------------------------------------------------------------------

/** One month's numbers for one person, the unassigned leads, or the team. */
export interface ForecastCell {
  /** Σ value × probability of the open leads closing in the month, in cents. */
  weighted: number;
  /** Σ full value of the same leads, in cents. */
  bestCase: number;
  /** How many leads are behind weighted and best case. */
  openCount: number;
  /** Σ value of the leads won in the month, in cents; null = "—" (no Won status, or a month still to come). */
  wonSoFar: number | null;
  /** How many leads are behind Won so far (0 when it is null). */
  wonCount: number;
}

export function emptyCell(month: ForecastMonth): ForecastCell {
  return { weighted: 0, bestCase: 0, openCount: 0, wonSoFar: month.future || !hasWonStatus() ? null : 0, wonCount: 0 };
}

/** A row of the per-person table (admins) or the viewer's own row (reps). */
export interface ForecastPerson {
  /** A user id, or "unassigned" for leads with no rep (admins only). */
  id: string;
  name: string;
  role: "admin" | "rep" | null;
  /** "pending" or "disabled" when the account isn't approved (listed only because they own counted leads). */
  accountNote: string | null;
}

export interface ForecastRow {
  kind: "person" | "team";
  person: ForecastPerson | null;
  /** One per month, in the order of `ForecastView.months`. */
  cells: ForecastCell[];
}

/** One lead in an inline list. */
export interface ForecastLead {
  leadId: string;
  organizationId: string;
  organizationName: string;
  /** The rep's name, or null when unassigned. */
  repName: string | null;
  status: LeadStatus;
  value: number;
  probability: number;
  weighted: number;
  expectedCloseDate: string | null;
}

export interface ForecastLeadList {
  total: number;
  /** The first `FORECAST_LIST_LIMIT`, largest first. */
  leads: ForecastLead[];
}

/** Open leads with a value whose close date is outside the three months (in no total). */
export interface ForecastOutside {
  count: number;
  value: number;
}

/** What the forecast page's scope is: the whole team (admins), one person (or unassigned), or the viewer. */
export type ForecastScope = { kind: "team" } | { kind: "person"; person: ForecastPerson };

export interface ForecastView {
  viewerRole: "admin" | "rep";
  viewerId: string;
  today: string;
  months: ForecastMonth[];
  /** Whose numbers the month cards, the lists and the undated block show. */
  scope: ForecastScope;
  /** A `?rep=` the viewer may not use or that names no one (the page says so and shows the default). */
  notice: string | null;
  /** The scope's numbers per month. */
  cards: ForecastCell[];
  /** The whole team's numbers per month (reps see these as totals only, with no leads behind them). */
  team: ForecastCell[];
  /** Admins: one row per listed person (and Unassigned when it has numbers), then Team. Reps: null. */
  table: ForecastRow[] | null;
  /** The month whose leads are listed (`?month=`), or null. */
  openMonth: ForecastMonth | null;
  /** For `openMonth`, in scope: the open leads behind weighted and best case. */
  monthLeads: ForecastLeadList | null;
  /** For `openMonth`, in scope: the leads won in it (null when Won so far is "—"). */
  wonLeads: ForecastLeadList | null;
  /** In scope: open leads with a value and no expected close date. */
  undated: ForecastLeadList & { value: number };
  /** In scope: open leads without a value (in no number; a count and a link). */
  noValueCount: number;
  /** In scope: open leads with a value closing before this month, or after the third. */
  before: ForecastOutside;
  after: ForecastOutside;
  /** Whether "Won so far" can count anything (the CRM has a Won status). */
  wonAvailable: boolean;
}

/** Adds one lead's numbers to a cell (open: weighted and best case). */
export function addOpen(cell: ForecastCell, value: number, weighted: number): void {
  cell.weighted += weighted;
  cell.bestCase += value;
  cell.openCount += 1;
}

/** Adds one won lead's value to a cell (only where Won so far isn't "—"). */
export function addWon(cell: ForecastCell, value: number): void {
  if (cell.wonSoFar === null) return;
  cell.wonSoFar += value;
  cell.wonCount += 1;
}

// --- The page's URL ---------------------------------------------------------------------------

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ForecastParams {
  /** `?rep=<user id>` or `?rep=unassigned` (admins), else null. */
  rep: string | null;
  /** `?month=YYYY-MM`: the month whose leads are listed. */
  month: string | null;
}

/** Reads `?rep=&month=`; anything malformed is dropped (the server checks the rest). */
export function parseForecastParams(source: ParamSource): ForecastParams {
  const repRaw = first(source, "rep")?.trim() ?? "";
  const rep = repRaw === "unassigned" || UUID.test(repRaw) ? repRaw.toLowerCase() : null;
  const monthRaw = first(source, "month")?.trim() ?? "";
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthRaw) ? monthRaw : null;
  return { rep, month };
}

/** `/forecast` with the given rep and month (either left out when null). */
export function forecastHref({ rep, month }: Partial<ForecastParams>, hash?: string): string {
  const params = new URLSearchParams();
  if (rep) params.set("rep", rep);
  if (month) params.set("month", month);
  const search = params.toString();
  return `/forecast${search ? `?${search}` : ""}${hash ? `#${hash}` : ""}`;
}

// --- Links to the Organizations list (rule 6's spirit) -----------------------------------------

/**
 * The Organizations list filtered to the leads behind a number. The filters
 * are the list's own URL query (src/lib/lead-query.ts): `rep`, `deal=1` /
 * `deal=none` (has / has no deal value), `forecast=open` (open in the
 * forecast), `closeFrom` / `closeTo` (expected close date, inclusive) and
 * `close=none` (no expected close date). Sorted by deal value, largest first.
 * Built here by hand, not with `leadQueryToParams`, so this file and
 * lead-query.ts don't import each other; the names must match its parser.
 */
export function organizationsHref(filter: {
  /** A user id or "unassigned"; null for everyone the viewer can see. */
  rep: string | null;
  deal: "has" | "none";
  close?: { from?: string; to?: string } | "none";
}): string {
  const params = new URLSearchParams();
  if (filter.rep) params.set("rep", filter.rep);
  params.set("forecast", "open");
  params.set("deal", filter.deal === "has" ? "1" : "none");
  if (filter.close === "none") params.set("close", "none");
  else if (filter.close) {
    if (filter.close.from) params.set("closeFrom", filter.close.from);
    if (filter.close.to) params.set("closeTo", filter.close.to);
  }
  if (filter.deal === "has") {
    params.set("sort", "deal");
    params.set("dir", "desc");
  }
  return `/organizations?${params.toString()}`;
}

/** The list of open leads with a value closing in `month`, for `rep` (null: everyone). */
export function monthListHref(rep: string | null, month: ForecastMonth): string {
  return organizationsHref({ rep, deal: "has", close: { from: month.from, to: month.to } });
}

// --- Formatting -----------------------------------------------------------------------------

/** "$12,500", or "—" for a number that doesn't apply. */
export function formatMoney(cents: number | null): string {
  return cents === null ? "—" : formatUsd(cents);
}

/** "1 lead", "3 leads". */
export function leadsLabel(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "lead" : "leads"}`;
}

/** Cents as plain dollars for the CSV ("12500.00"); "" for none. */
export function csvDollars(cents: number | null): string {
  if (cents === null) return "";
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * The Forecast export as header and rows (unit 6.5: Download CSV and Send to
 * Google Sheet both write these, and the live Sheet's Forecast tab). One row
 * per person × month, as `rows` holds them.
 */
export function forecastExportTable(months: readonly ForecastMonth[], rows: readonly ForecastRow[]): { header: string[]; rows: (string | number)[][] } {
  const header = [
    "Person",
    "Role",
    "Month (ET)",
    "Month start",
    "Month end",
    "Weighted total (USD)",
    "Best case (USD)",
    "Open leads",
    "Won so far (USD)",
    "Won leads",
  ];
  const out = rows.flatMap((row) => {
    const name = row.kind === "team" ? "Team" : (row.person?.name ?? "");
    const role = row.person?.role === "admin" ? "Admin" : row.person?.role === "rep" ? "Rep" : "";
    return months.map((month, i) => {
      const cell = row.cells[i];
      return [
        name,
        role,
        month.label,
        month.from,
        month.to,
        csvDollars(cell.weighted),
        csvDollars(cell.bestCase),
        cell.openCount,
        csvDollars(cell.wonSoFar),
        cell.wonSoFar === null ? "" : cell.wonCount,
      ];
    });
  });
  return { header, rows: out };
}

/** The Forecast file's name, without ".csv" ("properlypr-forecast-2027-01"). */
export function forecastExportName(months: readonly ForecastMonth[]): string {
  return `properlypr-forecast-${months[0]?.key ?? ""}`;
}
