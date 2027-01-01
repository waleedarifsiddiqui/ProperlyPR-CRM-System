import { CLOSED_STATUSES, PIPELINE_ORDER, statusLabel } from "./statuses";
import { LEAD_STATUSES, type LeadStatus } from "./status-values";
import { addDays, formatLongDate } from "./time";

/**
 * Deal value, expected close date and probability (unit 4.1, done rules
 * `docs/done/reporting.md` 1, 2 and 3). Pure and safe in the browser: the
 * record's Deal block, the Settings card and the server (src/server/deal.ts)
 * all read these rules, and later units (4.2 Overview, 4.4 Forecast) read a
 * lead's numbers through `forecastValue` so every screen agrees.
 *
 * - The value is stored in US cents (`leads.deal_value_cents`), typed as a
 *   plain number of dollars with optional cents ("12500", "12,500.50").
 * - The expected close date is a calendar date (YYYY-MM-DD), shown as a date
 *   with no time ("Mar 3, 2027"), so no time zone applies to it.
 * - The probability is never stored per lead: it is the lead's status's % from
 *   Settings (`status_probabilities`, with the defaults below), read when the
 *   lead is shown. Changing the status, or an admin changing a %, changes the
 *   weighted value with no write to the lead.
 */

/** $100,000,000, the largest deal value accepted, in cents. */
export const DEAL_VALUE_MAX_CENTS = 10_000_000_000;

/** An expected close date may be at most this many days before today (Eastern). */
export const CLOSE_DATE_MAX_DAYS_PAST = 365;

/** …and at most this many days after it (ten years), to catch a mistyped year. */
export const CLOSE_DATE_MAX_DAYS_AHEAD = 3652;

/** A whole percent, 0 to 100, for each status. */
export type StatusProbabilities = Record<LeadStatus, number>;

/**
 * Rule 3: a lead moved to Won keeps its value as the amount won, at 100%.
 * Unit 4.1b added the Won status (open question 411); reports read this set
 * (or `to_status = 'won'` on the timeline) for "won".
 */
export const WON_STATUSES: ReadonlySet<LeadStatus> = new Set<LeadStatus>(["won"]);

/**
 * Rule 2's defaults, mapped to the CRM's statuses (open question 410): New 5,
 * Interested 20, Meeting booked 40, Won 100 (unit 4.1b), everything else 0.
 * The rule's "Contacted" (10) and "Proposal sent" (60) have no status of their
 * own in the CRM, so they are left out. Won's 100 lives here, not in a
 * `status_probabilities` row: it is fixed, so no row is ever saved for it.
 */
export const DEFAULT_STATUS_PROBABILITIES: StatusProbabilities = Object.fromEntries(
  LEAD_STATUSES.map((s) => [
    s,
    WON_STATUSES.has(s) ? 100 : s === "new" ? 5 : s === "interested" ? 20 : s === "meeting_booked" ? 40 : 0,
  ]),
) as StatusProbabilities;

/**
 * Rule 3: Not interested, Closed for now and Do not call keep the entered
 * value but count 0 in forecasts (so do leads in Trash, and leads carrying the
 * sticky do-not-call flag under another status). Their % is fixed at 0. Won
 * is in `CLOSED_STATUSES` (no more follow-up calls) but not here: it counts.
 */
export const NOT_COUNTED_STATUSES: ReadonlySet<LeadStatus> = new Set([...CLOSED_STATUSES].filter((s) => !WON_STATUSES.has(s)));

/** The statuses the Settings card lists, in pipeline order (the retired one is on no list). */
export const PROBABILITY_STATUSES: readonly LeadStatus[] = PIPELINE_ORDER;

/** Settings → "Probability by status" (admins): every status's %, and the last change. */
export interface ProbabilityCardView {
  percents: StatusProbabilities;
  /** The most recent save of any status's %, or null while every status is on its default. */
  lastChange: { at: string; byName: string | null } | null;
}

/** Whether an admin may set this status's %(closed statuses are fixed at 0, Won at 100). */
export function isProbabilityEditable(status: LeadStatus): boolean {
  return !NOT_COUNTED_STATUSES.has(status) && !WON_STATUSES.has(status) && PROBABILITY_STATUSES.includes(status);
}

/** Saved rows over the defaults; a fixed status always reads its fixed %. */
export function resolveProbabilities(rows: readonly { status: LeadStatus; percent: number }[]): StatusProbabilities {
  const out = { ...DEFAULT_STATUS_PROBABILITIES };
  for (const row of rows) {
    if (Number.isInteger(row.percent) && row.percent >= 0 && row.percent <= 100) out[row.status] = row.percent;
  }
  for (const s of LEAD_STATUSES) {
    if (NOT_COUNTED_STATUSES.has(s)) out[s] = 0;
    if (WON_STATUSES.has(s)) out[s] = 100;
  }
  return out;
}

/** What `forecastValue` reads from a lead. */
export interface DealLead {
  status: LeadStatus;
  /** Cents, or null/undefined when no value was entered. */
  dealValueCents?: number | null;
  /** The sticky do-not-call flag. */
  doNotCall?: boolean;
  /** Set when the lead (or its organization) is in Trash. */
  deletedAt?: Date | string | null;
}

export interface ForecastValue {
  /** The entered value in cents (kept whatever the status), or null when none was entered. */
  value: number | null;
  /** The lead's probability, whole percent: its status's %, 100 for Won, 0 when not counted. */
  probability: number;
  /** value × probability in cents (rounded to the cent); null when there is no value. */
  weighted: number | null;
  /** Whether forecasts count this lead (false for the closed statuses, do not call and Trash). */
  countsInForecast: boolean;
  /** Why it isn't counted, in words ("Not interested"), or null when it is. */
  notCountedReason: string | null;
}

/**
 * A lead's numbers for the record and for reporting (rule 3). Won keeps its
 * value as the amount won (100%, counted, even with the sticky do-not-call
 * flag: the deal is already won); Not interested, Closed for now, Do not call
 * (status or flag) and Trash keep the value but count 0; every other status
 * counts value × its %.
 */
export function forecastValue(lead: DealLead, probabilities: StatusProbabilities): ForecastValue {
  const value = typeof lead.dealValueCents === "number" ? lead.dealValueCents : null;
  const notCountedReason = lead.deletedAt
    ? "In Trash"
    : NOT_COUNTED_STATUSES.has(lead.status)
      ? statusLabel(lead.status)
      : lead.doNotCall && !WON_STATUSES.has(lead.status)
        ? "Do not call"
        : null;
  if (notCountedReason) return { value, probability: 0, weighted: value === null ? null : 0, countsInForecast: false, notCountedReason };
  const probability = WON_STATUSES.has(lead.status) ? 100 : (probabilities[lead.status] ?? DEFAULT_STATUS_PROBABILITIES[lead.status] ?? 0);
  return {
    value,
    probability,
    weighted: value === null ? null : Math.round((value * probability) / 100),
    countsInForecast: true,
    notCountedReason: null,
  };
}

// --- Formatting ------------------------------------------------------------------------------

const wholeUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const centsUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });

/** "$12,500" for whole dollars, "$12,500.50" otherwise. */
export function formatUsd(cents: number): string {
  return cents % 100 === 0 ? wholeUsd.format(cents / 100) : centsUsd.format(cents / 100);
}

/** The value as the edit box starts: "12500" or "12500.50"; "" for none. */
export function dealValueInput(cents: number | null | undefined): string {
  if (typeof cents !== "number") return "";
  const dollars = Math.trunc(cents / 100);
  const rest = cents % 100;
  return rest === 0 ? String(dollars) : `${dollars}.${String(rest).padStart(2, "0")}`;
}

// --- Parsing (the form runs these first; the server runs them again, and that counts) ---------

export type ParsedDealValue = { ok: true; cents: number | null } | { ok: false; error: string };

/**
 * A deal value as typed: a plain number of US dollars with up to two decimals
 * ("12500", "12500.5", "12,500.50"; a leading "$" and thousands commas are
 * allowed). Empty clears it. Negative values and values over $100,000,000 are
 * refused with the reason.
 */
export function parseDealValue(input: unknown): ParsedDealValue {
  if (input === null || input === undefined) return { ok: true, cents: null };
  if (typeof input !== "string") return { ok: false, error: "Deal value must be a number of US dollars, like 12500." };
  const text = input.trim().replace(/^\$\s*/, "").replace(/\s+/g, "");
  if (!text) return { ok: true, cents: null };
  if (/^[-−–]/.test(text)) return { ok: false, error: "A deal value can't be negative." };
  // Thousands commas only where they belong ("12,500", not "1,25").
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{1,2}))?$/.exec(text);
  if (!m || (!m[1] && !m[2])) {
    return { ok: false, error: "Deal value must be a number of US dollars with up to two decimals, like 12500 or 12500.50." };
  }
  const whole = (m[1] ?? "0").replace(/,/g, "").replace(/^0+(?=\d)/, "");
  if (whole.length > 11) return { ok: false, error: "A deal value can be at most $100,000,000." };
  const cents = Number(whole) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (cents > DEAL_VALUE_MAX_CENTS) return { ok: false, error: "A deal value can be at most $100,000,000." };
  return { ok: true, cents };
}

export type ParsedCloseDate = { ok: true; date: string | null } | { ok: false; error: string };

function isCalendarDate(text: string): boolean {
  const [y, m, d] = text.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * An expected close date (YYYY-MM-DD, what a date box gives). Empty clears
 * it. A date more than a year before `today` (Eastern, YYYY-MM-DD) or more
 * than ten years after it is refused with the reason.
 */
export function parseExpectedCloseDate(input: unknown, today: string): ParsedCloseDate {
  if (input === null || input === undefined) return { ok: true, date: null };
  if (typeof input !== "string") return { ok: false, error: "Expected close date must be a date, like 2027-03-17." };
  const text = input.trim();
  if (!text) return { ok: true, date: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !isCalendarDate(text)) {
    return { ok: false, error: "Expected close date must be a date, like 2027-03-17." };
  }
  const earliest = addDays(today, -CLOSE_DATE_MAX_DAYS_PAST);
  if (text < earliest) {
    return { ok: false, error: `The expected close date can't be more than a year in the past (${formatLongDate(earliest)} at the earliest).` };
  }
  const latest = addDays(today, CLOSE_DATE_MAX_DAYS_AHEAD);
  if (text > latest) {
    return { ok: false, error: `The expected close date can't be more than ten years ahead (${formatLongDate(latest)} at the latest).` };
  }
  return { ok: true, date: text };
}

/** The Deal block's edit: either field, as typed ("" clears it). */
export interface DealEditInput {
  dealValue?: string;
  expectedCloseDate?: string;
}

export interface DealChanges {
  dealValueCents?: number | null;
  expectedCloseDate?: string | null;
}

export type ParsedDealEdit = { ok: true; changes: DealChanges } | { ok: false; field: keyof DealEditInput | null; error: string };

/** Reads a Deal edit; unknown fields are refused, and each message names its field. */
export function parseDealEdit(input: unknown, today: string): ParsedDealEdit {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, field: null, error: "Nothing to save." };
  const changes: DealChanges = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (key === "dealValue") {
      const parsed = parseDealValue(raw);
      if (!parsed.ok) return { ok: false, field: key, error: parsed.error };
      changes.dealValueCents = parsed.cents;
    } else if (key === "expectedCloseDate") {
      const parsed = parseExpectedCloseDate(raw, today);
      if (!parsed.ok) return { ok: false, field: key, error: parsed.error };
      changes.expectedCloseDate = parsed.date;
    } else {
      return { ok: false, field: null, error: `"${key}" isn't a deal field.` };
    }
  }
  return { ok: true, changes };
}

/**
 * The timeline line for a Deal edit (an `edit` row), before → after:
 * "Deal value: — → $12,500. Expected close: Mar 3, 2027 → Mar 17, 2027."
 */
export function describeDealEdit(
  before: { dealValueCents: number | null; expectedCloseDate: string | null },
  changes: DealChanges,
): string {
  const parts: string[] = [];
  if ("dealValueCents" in changes) {
    const show = (c: number | null | undefined) => (typeof c === "number" ? formatUsd(c) : "—");
    parts.push(`Deal value: ${show(before.dealValueCents)} → ${show(changes.dealValueCents)}.`);
  }
  if ("expectedCloseDate" in changes) {
    const show = (d: string | null | undefined) => (d ? formatLongDate(d) : "—");
    parts.push(`Expected close: ${show(before.expectedCloseDate)} → ${show(changes.expectedCloseDate)}.`);
  }
  return parts.join(" ");
}

export type ParsedProbabilities = { ok: true; percents: Partial<StatusProbabilities> } | { ok: false; status: LeadStatus | null; error: string };

/**
 * The Settings card's save: status → whole percent 0–100 (a number, or digits
 * as text). Only statuses an admin may set; a closed status (fixed at 0), Won
 * (fixed at 100) or an unknown key is refused.
 */
export function parseProbabilities(input: unknown): ParsedProbabilities {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, status: null, error: "Nothing to save." };
  const percents: Partial<StatusProbabilities> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!(LEAD_STATUSES as readonly string[]).includes(key)) return { ok: false, status: null, error: `"${key}" isn't a status.` };
    const status = key as LeadStatus;
    if (WON_STATUSES.has(status)) {
      return { ok: false, status, error: `${statusLabel(status)} always counts at 100%: the deal value is the amount won.` };
    }
    if (!isProbabilityEditable(status)) {
      return { ok: false, status, error: `${statusLabel(status)} is never counted in forecasts, so its probability stays 0%.` };
    }
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim().replace(/%$/, "").trim() : "";
    if (!/^\d{1,3}$/.test(text) || Number(text) > 100) {
      return { ok: false, status, error: `${statusLabel(status)}: the probability must be a whole number from 0 to 100.` };
    }
    percents[status] = Number(text);
  }
  return { ok: true, percents };
}
