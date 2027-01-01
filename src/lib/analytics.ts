import { parseDateParam } from "./calls";
import { LEAD_SOURCE_LABELS, LEAD_SOURCES, type LeadSource } from "./lead-source";
import type { LeadStatus } from "./status-values";
import { addDays, daysBetween, easternDate, easternInstant, formatLongDate, formatShortDate } from "./time";

/**
 * Sales Analytics (unit 4.3a; done rules docs/done/reporting.md 4, 7, 8, 9,
 * 17). The browser-safe half: the period in the URL, the metrics and their
 * definitions, and how each number is shown. The queries are in
 * src/server/analytics.ts; every number there is computed live from the
 * CRM's own tables (calls, lead_status_history, tasks, lead_emails,
 * lead_email_messages, received_emails, and the shared obligation of
 * src/server/obligation.ts). Nothing is fetched from JustCall or Instantly.
 *
 * Every day, week and month boundary is US Eastern (docs/done/eastern-times.md;
 * reporting.md rule 7 says "PKT days", written before Eastern became binding:
 * open question 430).
 *
 * Where a definition is a judgement it is written here, next to the constant
 * the server's SQL follows, and is an open question for the user (430
 * onwards, raised with the unit; the orchestrator files them in
 * docs/open-questions-phase3.md).
 */

// --- The period (in the URL: ?period=today|week|month|custom&from=&to=) -------------

export const ANALYTICS_PERIODS = ["today", "week", "month", "custom"] as const;
export type AnalyticsPeriodKind = (typeof ANALYTICS_PERIODS)[number];

export const PERIOD_LABELS: Record<AnalyticsPeriodKind, string> = {
  today: "Today",
  week: "This week",
  month: "This month",
  custom: "Custom range",
};

/** The default period when the URL names none. */
export const DEFAULT_PERIOD: Exclude<AnalyticsPeriodKind, "custom"> = "week";

/** A custom range may cover at most this many days (two years), so one page load stays one bounded query. */
export const MAX_RANGE_DAYS = 731;

export interface AnalyticsPeriod {
  kind: AnalyticsPeriodKind;
  /** First Eastern calendar day, YYYY-MM-DD, inclusive. */
  from: string;
  /** Last Eastern calendar day, YYYY-MM-DD, inclusive. */
  to: string;
  /** The Eastern day the page was read on. */
  today: string;
  /** "This week (Dec 28, 2026 – Jan 3, 2027)". */
  label: string;
  /** The period includes today, so snapshot numbers ("leads without a next step now") can be shown for it. */
  includesToday: boolean;
  /** Why the URL's period wasn't used as given (a bad or reversed custom range), or null. */
  notice: string | null;
}

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Week start (open question 432): Monday. An Eastern week runs Monday to
 * Sunday (the working week first, the weekend at its end).
 */
export function weekStart(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 Sunday
  return addDays(date, -((weekday + 6) % 7));
}

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function monthEnd(date: string): string {
  const [y, m] = date.split("-").map(Number);
  return addDays(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`, -1);
}

function rangeLabel(from: string, to: string): string {
  if (from === to) return formatLongDate(from);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${sameYear ? formatShortDate(from) : formatLongDate(from)} – ${formatLongDate(to)}`;
}

function build(kind: AnalyticsPeriodKind, from: string, to: string, today: string, notice: string | null): AnalyticsPeriod {
  return {
    kind,
    from,
    to,
    today,
    label: `${PERIOD_LABELS[kind]} (${rangeLabel(from, to)})`,
    includesToday: from <= today && today <= to,
    notice,
  };
}

/** The period for fixed kinds, as of the Eastern day `today`. */
export function fixedPeriod(kind: Exclude<AnalyticsPeriodKind, "custom">, today: string): AnalyticsPeriod {
  switch (kind) {
    case "today":
      return build("today", today, today, today, null);
    case "week":
      return build("week", weekStart(today), addDays(weekStart(today), 6), today, null);
    case "month":
      return build("month", monthStart(today), monthEnd(today), today, null);
  }
}

/**
 * The period a URL asks for, in Eastern days. A custom range needs two real
 * dates (`from` ≤ `to`, at most `MAX_RANGE_DAYS` days); otherwise This week
 * is shown with a notice saying why. Dates after today are allowed (a month
 * or week runs past today too); they simply hold nothing yet.
 */
export function parsePeriod(source: ParamSource, now: Date = new Date()): AnalyticsPeriod {
  const today = easternDate(now);
  const kind = first(source, "period");
  if (kind === "today" || kind === "week" || kind === "month") return fixedPeriod(kind, today);
  if (kind === "custom") {
    const from = parseDateParam(first(source, "from"));
    const to = parseDateParam(first(source, "to"));
    const fallback = (notice: string) => ({ ...fixedPeriod(DEFAULT_PERIOD, today), notice });
    if (!from || !to) return fallback("Pick both dates of the custom range. Showing this week instead.");
    if (from > to) return fallback("The custom range ends before it starts. Showing this week instead.");
    if (daysBetween(from, to) + 1 > MAX_RANGE_DAYS) return fallback("A custom range can cover at most two years. Showing this week instead.");
    return build("custom", from, to, today, null);
  }
  return fixedPeriod(DEFAULT_PERIOD, today);
}

/** The period's instants: from Eastern midnight of `from` to Eastern midnight after `to` (end exclusive). */
export function periodBounds(period: Pick<AnalyticsPeriod, "from" | "to">): { start: Date; end: Date } {
  return { start: easternInstant(period.from), end: easternInstant(addDays(period.to, 1)) };
}

/** The query string that reproduces the period (no leading "?"). */
export function periodSearch(period: Pick<AnalyticsPeriod, "kind" | "from" | "to">): string {
  const params = new URLSearchParams({ period: period.kind });
  if (period.kind === "custom") {
    params.set("from", period.from);
    params.set("to", period.to);
  }
  return params.toString();
}

/** How many weeks the trend covers (rule 8: "the last 8 weeks"). */
export const TREND_WEEKS = 8;

export interface TrendWeek {
  from: string;
  to: string;
  /** "Dec 29": the week's Monday. */
  label: string;
  /** The week that holds today (so far). */
  current: boolean;
}

/** The last eight Eastern weeks, oldest first, the last being the week that holds `today` (to date). */
export function trendWeeks(today: string): TrendWeek[] {
  const thisWeek = weekStart(today);
  return Array.from({ length: TREND_WEEKS }, (_, i) => {
    const from = addDays(thisWeek, -7 * (TREND_WEEKS - 1 - i));
    return { from, to: addDays(from, 6), label: formatShortDate(from), current: from === thisWeek };
  });
}

// --- Definitions the server's SQL follows (each an open question) -------------------

/**
 * Connected (open question 431): an outgoing call whose JustCall call type is
 * "answered" (compared lower case, letters only, as src/lib/calls.ts compares
 * types). Calls stored before unit 2.3b recorded no call type; those count as
 * connected when they lasted at least `LEGACY_CONNECTED_MIN_SECONDS`.
 */
export const CONNECTED_CALL_TYPE = "answered";
export const LEGACY_CONNECTED_MIN_SECONDS = 30;

/** The same rule in TypeScript (the server uses SQL; this is for reading and for later callers). */
export function isConnectedCall(call: { direction: string | null; callType: string | null; durationSeconds: number | null }): boolean {
  if (call.direction !== "outgoing") return false;
  if (call.callType === null) return (call.durationSeconds ?? 0) >= LEGACY_CONNECTED_MIN_SECONDS;
  return call.callType.toLowerCase().replace(/[^a-z]/g, "") === CONNECTED_CALL_TYPE;
}

/**
 * The statuses whose moves are counted (open question 433). A status change
 * counts for the person who made it; one no person made (a JustCall
 * disposition, Instantly, the CRM itself) counts for the lead's rep. A lead
 * counts once per status per period, however many times it moved there;
 * a change to the status it already had (a meeting rescheduled) is not a move.
 * The team total counts each lead once too.
 */
export const INTERESTED_STATUS: LeadStatus = "interested";
export const MEETING_STATUS: LeadStatus = "meeting_booked";
/**
 * Won (open question 434): the status `won` since unit 4.1b (`WON_STATUSES` in
 * src/lib/deal.ts holds exactly this status). The server counts moves to it
 * like the two above. Null would show the column as "—" and count nothing.
 */
export const WON_STATUS: LeadStatus | null = "won";

/*
 * Follow-up discipline (open question 435):
 * - Steps done: tasks marked done in the period, custom tasks left out (as the
 *   shared obligation leaves them out), counted for whoever marked them done
 *   (the owner when that isn't recorded). On time: done at or before its due
 *   time; overdue: done after it (Today's "overdue" is a due time before now).
 * - Leads without a next step: the shared obligation (src/server/obligation.ts,
 *   the one Today reads): the rep's leads that owe nothing (no open step, no
 *   booked meeting, not a first call), leaving out Trash, Do not call, paused
 *   contacts and Closed for now. It is a snapshot the CRM can only take now
 *   (no daily history is kept), so it is shown for periods that include today
 *   and for the current week of the trend only ("—" otherwise).
 * - Days to first follow-up: for each lead whose first logged outcome falls in
 *   the period (counted for whoever logged it, else the lead's rep), the time
 *   from that outcome to the first step on the lead that was set by it or
 *   later and then marked done, in days (to one decimal). Leads with no such
 *   step done yet are left out of the average.
 *
 * Emails (open question 436):
 * - Emails sent: emails sent from the CRM to a lead, by the person who sent
 *   them: through their Gmail (`lead_emails`) and replies sent from the CRM to
 *   Instantly conversations.
 * - Replies received: emails from a lead that arrived in the period on the
 *   rep's leads (the lead's rep now): the shared mailbox's emails matched to a
 *   lead, and replies in Instantly conversations, auto-replies left out.
 * - Reply rate: of the leads the person emailed from the CRM in the period,
 *   the share that wrote back after that person's first email to them in the period.
 * - Texts sent and received: SMS isn't built (unit 3.8 is on hold), so "—".
 */

// --- Metrics -------------------------------------------------------------------------

/** The raw counts behind one row (a person, or the team) for one period. */
export interface AnalyticsCounts {
  callsMade: number;
  connected: number;
  talkSeconds: number;
  interested: number;
  meetingsBooked: number;
  /** Null while the CRM has no Won status (`WON_STATUS`). */
  won: number | null;
  stepsOnTime: number;
  stepsLate: number;
  /** Null when the period doesn't include today (a snapshot taken now). */
  noNextStep: number | null;
  firstFollowUpDays: number;
  firstFollowUpLeads: number;
  emailsSent: number;
  replies: number;
  leadsEmailed: number;
  leadsReplied: number;
  /** Unit 4.6: coaching scores (call_scores, status done) on the person's calls, by the call's start. */
  scoredCalls: number;
  questionsAsked: number;
  questionsTotal: number;
  /** The scored calls' talk shares added up (0-1 each), and how many had one. */
  talkShareSum: number;
  talkShareCalls: number;
  objections: number;
}

export const EMPTY_COUNTS: AnalyticsCounts = {
  callsMade: 0,
  connected: 0,
  talkSeconds: 0,
  interested: 0,
  meetingsBooked: 0,
  won: null,
  stepsOnTime: 0,
  stepsLate: 0,
  noNextStep: null,
  firstFollowUpDays: 0,
  firstFollowUpLeads: 0,
  emailsSent: 0,
  replies: 0,
  leadsEmailed: 0,
  leadsReplied: 0,
  scoredCalls: 0,
  questionsAsked: 0,
  questionsTotal: 0,
  talkShareSum: 0,
  talkShareCalls: 0,
  objections: 0,
};

export const METRIC_KEYS = [
  "callsMade",
  "connected",
  "answerRate",
  "talkTime",
  "interested",
  "meetingsBooked",
  "won",
  "callToMeeting",
  "stepsOnTime",
  "stepsLate",
  "noNextStep",
  "firstFollowUp",
  "emailsSent",
  "replies",
  "replyRate",
  "textsSent",
  "textsReceived",
  "callsScored",
  "questionsAskedRate",
  "talkShare",
  "objectionsPerCall",
] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

type MetricFormat = "count" | "rate" | "duration" | "days" | "average";

export interface MetricDef {
  key: MetricKey;
  /** The column heading. */
  label: string;
  /** What counts, in one sentence (the detail page and the "How each number is counted" list). */
  note: string;
  format: MetricFormat;
}

export const METRICS: Record<MetricKey, MetricDef> = {
  callsMade: { key: "callsMade", label: "Calls made", format: "count", note: "Outgoing calls the person made in JustCall or the Sales Dialer, by the call's start time." },
  connected: {
    key: "connected",
    label: "Connected",
    format: "count",
    note: `Outgoing calls JustCall marks answered (older calls with no call type: ${LEGACY_CONNECTED_MIN_SECONDS} seconds or longer).`,
  },
  answerRate: { key: "answerRate", label: "Answer rate", format: "rate", note: "Connected calls ÷ calls made." },
  talkTime: { key: "talkTime", label: "Talk time", format: "duration", note: "The length of the connected calls added up, in hours and minutes." },
  interested: {
    key: "interested",
    label: "Interested",
    format: "count",
    note: "Leads moved to Interested in the period, each lead once. A move counts for the person who made it; JustCall's and Instantly's moves count for the lead's rep.",
  },
  meetingsBooked: {
    key: "meetingsBooked",
    label: "Meeting booked",
    format: "count",
    note: "Leads moved to Meeting booked in the period, each lead once (a rescheduled meeting isn't a new move).",
  },
  won: { key: "won", label: "Won", format: "count", note: "Leads moved to Won in the period, each lead once. A move counts for the person who made it; moves with no person behind them count for the lead's rep." },
  callToMeeting: { key: "callToMeeting", label: "Call to meeting", format: "rate", note: "Meetings booked ÷ calls made." },
  stepsOnTime: {
    key: "stepsOnTime",
    label: "Steps on time",
    format: "count",
    note: "Follow-up steps and tasks marked done in the period at or before their due time (custom tasks left out), for whoever marked them done.",
  },
  stepsLate: { key: "stepsLate", label: "Steps overdue", format: "count", note: "Steps and tasks marked done in the period after their due time." },
  noNextStep: {
    key: "noNextStep",
    label: "No next step",
    format: "count",
    note: "The person's leads that owe nothing right now (Today's rule: no open step, no booked meeting, not a first call), leaving out Trash, Do not call and Closed for now. Known only for now, so shown for periods that include today.",
  },
  firstFollowUp: {
    key: "firstFollowUp",
    label: "Days to first follow-up",
    format: "days",
    note: "For leads whose first outcome was logged in the period: the average days from that outcome to the first step after it marked done.",
  },
  emailsSent: { key: "emailsSent", label: "Emails sent", format: "count", note: "Emails the person sent to leads from the CRM (their Gmail, and replies in Instantly conversations)." },
  replies: {
    key: "replies",
    label: "Replies",
    format: "count",
    note: "Emails from leads that arrived in the period on the person's leads (the shared mailbox and Instantly conversations, auto-replies left out).",
  },
  replyRate: { key: "replyRate", label: "Reply rate", format: "rate", note: "Of the leads the person emailed in the period, the share that wrote back afterwards." },
  textsSent: { key: "textsSent", label: "Texts sent", format: "count", note: "Texting isn't built in the CRM yet, so nothing is counted." },
  textsReceived: { key: "textsReceived", label: "Texts received", format: "count", note: "Texting isn't built in the CRM yet, so nothing is counted." },
  // Unit 4.6 (docs/done/call-scoring.md rule 2): from the coaching scores Claude made of the person's calls (call_scores).
  callsScored: {
    key: "callsScored",
    label: "Calls scored",
    format: "count",
    note: "The person's calls (made or taken) in the period that have coaching notes, by the call's start time. Calls with no JustCall transcript, or one too short to score, aren't scored.",
  },
  questionsAskedRate: {
    key: "questionsAskedRate",
    label: "Questions asked",
    format: "rate",
    note: "Of the call script's qualifying questions on the scored calls, the share Claude found asked in the transcript (calls with no script left out).",
  },
  talkShare: {
    key: "talkShare",
    label: "Talk share",
    format: "rate",
    note: "The average share of each scored call the rep spoke, worked out from the transcript's speaking times (or words). Calls where it can't be told are left out.",
  },
  objectionsPerCall: {
    key: "objectionsPerCall",
    label: "Objections per call",
    format: "average",
    note: "Objections Claude heard on the scored calls, divided by the calls scored.",
  },
};

export interface MetricGroup {
  id: "calls" | "conversion" | "follow_up" | "emails" | "coaching";
  label: string;
  /** The short header note: what counts. */
  note: string;
  metrics: MetricKey[];
}

export const METRIC_GROUPS: readonly MetricGroup[] = [
  { id: "calls", label: "Calls", note: "Outgoing calls; connected = answered", metrics: ["callsMade", "connected", "answerRate", "talkTime"] },
  { id: "conversion", label: "Conversion", note: "Leads moved to each status, each once", metrics: ["interested", "meetingsBooked", "won", "callToMeeting"] },
  { id: "follow_up", label: "Follow-up discipline", note: "Steps marked done vs their due time", metrics: ["stepsOnTime", "stepsLate", "noNextStep", "firstFollowUp"] },
  { id: "emails", label: "Emails and texts", note: "Sent from the CRM; replies from leads", metrics: ["emailsSent", "replies", "replyRate", "textsSent", "textsReceived"] },
  // Unit 4.6: per-rep averages of the calls' coaching scores.
  { id: "coaching", label: "Coaching", note: "Claude's reading of call transcripts", metrics: ["callsScored", "questionsAskedRate", "talkShare", "objectionsPerCall"] },
];

/** A ratio, or null when there is nothing to divide by. */
export function ratio(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/**
 * A metric's value for a row. `people` > 1 makes it the team average: counts,
 * talk time and "no next step" divided by the number of people; rates and
 * days stay the team's own ratio (the whole team's connected ÷ calls made),
 * so a person with a handful of calls can't skew them. Null: "—".
 */
export function metricValue(key: MetricKey, counts: AnalyticsCounts, people = 1): number | null {
  const per = (n: number | null) => (n === null ? null : people > 1 ? n / people : n);
  switch (key) {
    case "callsMade":
      return per(counts.callsMade);
    case "connected":
      return per(counts.connected);
    case "answerRate":
      return ratio(counts.connected, counts.callsMade);
    case "talkTime":
      return per(counts.talkSeconds);
    case "interested":
      return per(counts.interested);
    case "meetingsBooked":
      return per(counts.meetingsBooked);
    case "won":
      return per(counts.won);
    case "callToMeeting":
      return ratio(counts.meetingsBooked, counts.callsMade);
    case "stepsOnTime":
      return per(counts.stepsOnTime);
    case "stepsLate":
      return per(counts.stepsLate);
    case "noNextStep":
      return per(counts.noNextStep);
    case "firstFollowUp":
      return ratio(counts.firstFollowUpDays, counts.firstFollowUpLeads);
    case "emailsSent":
      return per(counts.emailsSent);
    case "replies":
      return per(counts.replies);
    case "replyRate":
      return ratio(counts.leadsReplied, counts.leadsEmailed);
    case "textsSent":
    case "textsReceived":
      return null;
    case "callsScored":
      return per(counts.scoredCalls);
    case "questionsAskedRate":
      return ratio(counts.questionsAsked, counts.questionsTotal);
    case "talkShare":
      return ratio(counts.talkShareSum, counts.talkShareCalls);
    case "objectionsPerCall":
      return ratio(counts.objections, counts.scoredCalls);
  }
}

/** "1:05" for 65 minutes (hours and minutes, rounded to the minute). */
export function formatTalkTime(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

const DASH = "—";

/** A metric value as shown: "12", "12.5" (an average), "34%", "1:05", "2.3"; "—" for nothing. */
export function formatMetric(key: MetricKey, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return DASH;
  switch (METRICS[key].format) {
    case "rate":
      return `${Math.round(value * 100)}%`;
    case "duration":
      return formatTalkTime(value);
    case "days":
    case "average":
      return value.toFixed(1);
    case "count":
      return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
  }
}

/** The CSV's cell for a metric: plain numbers (rates as whole percents, talk time h:mm), empty for "—". */
export function csvMetric(key: MetricKey, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "";
  switch (METRICS[key].format) {
    case "rate":
      return String(Math.round(value * 100));
    case "duration":
      return formatTalkTime(value);
    case "days":
    case "average":
      return value.toFixed(1);
    case "count":
      return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
}

/** The CSV's column heading for a metric ("Answer rate (%)", "Talk time (h:mm)"). */
export function csvHeading(key: MetricKey): string {
  const def = METRICS[key];
  if (def.format === "rate") return `${def.label} (%)`;
  if (def.format === "duration") return `${def.label} (h:mm)`;
  return def.label;
}

// --- The shapes the server sends ------------------------------------------------------

export interface AnalyticsPerson {
  id: string;
  name: string;
  role: "admin" | "rep";
}

export interface AnalyticsRow {
  /** `person`: one person; `team_total` (admins) or `team_average` (reps). */
  kind: "person" | "team_total" | "team_average";
  /** Null for the team rows. */
  person: AnalyticsPerson | null;
  counts: AnalyticsCounts;
  /** How many people the row stands for (the team average divides by it). */
  people: number;
  /** The last eight weeks' counts, oldest first (same order as `SalesAnalytics.weeks`); null where the trend isn't shown. */
  trend: AnalyticsCounts[] | null;
}

export interface SalesAnalytics {
  period: AnalyticsPeriod;
  viewerRole: "admin" | "rep";
  viewerId: string;
  /** Admins: every person's row, then Team total. Reps: their own row, then Team average. */
  rows: AnalyticsRow[];
  weeks: TrendWeek[];
  /** Unit 4.3b: conversion by source for the period (admins: every lead; reps: their own leads). */
  bySource: SourceConversion;
}

// --- Conversion by source (unit 4.3b; done rule lead-source.md 3) ---------------------

/**
 * Conversion by source (open question 873 for the judgement calls): for the
 * period, per lead source, how many leads were added, and how many were moved
 * to Interested, Meeting booked and Won, each lead once per status, counted
 * exactly as the table above counts its Conversion group (a change to the
 * status the lead already had isn't a move). Leads in Trash still count, as
 * they do above. Admins see every lead; a rep only the leads that are theirs
 * now (the lead's current rep; rule 4), so no one else's numbers show.
 */
export interface SourceConversionCounts {
  /** Leads added in the period (the lead's creation time). */
  added: number;
  interested: number;
  meetingsBooked: number;
  /** Null while the CRM has no Won status (`WON_STATUS`). */
  won: number | null;
}

export interface SourceConversionRow extends SourceConversionCounts {
  source: LeadSource;
}

export interface SourceConversion {
  /** `all`: every lead (admins); `own`: the viewer's own leads (reps). */
  scope: "all" | "own";
  /** One row per source, in `LEAD_SOURCES` order; API only when it has anything (nothing sets it yet). */
  rows: SourceConversionRow[];
  /** The rows added up (each lead has one source, so nothing is counted twice). */
  total: SourceConversionCounts;
}

export const SOURCE_CONVERSION_COLUMNS = ["added", "interested", "meetingsBooked", "won"] as const;
export type SourceConversionColumn = (typeof SOURCE_CONVERSION_COLUMNS)[number];

export const SOURCE_CONVERSION_LABELS: Record<SourceConversionColumn, string> = {
  added: "Leads added",
  interested: "Interested",
  meetingsBooked: "Meeting booked",
  won: "Won",
};

/** What each column counts (the definitions under the table). */
export const SOURCE_CONVERSION_NOTES: Record<SourceConversionColumn, string> = {
  added: "Leads the CRM added in the period, by where they came from (a CSV file, N8N, a Sales Dialer campaign, by hand, a referral).",
  interested: "Of all leads from that source, however old, the ones moved to Interested in the period, each lead once.",
  meetingsBooked: "The ones moved to Meeting booked in the period, each lead once (a rescheduled meeting isn't a new move).",
  won: "The ones moved to Won in the period, each lead once.",
};

/** The empty counts for one source. */
export function emptySourceCounts(): SourceConversionCounts {
  return { added: 0, interested: 0, meetingsBooked: 0, won: WON_STATUS === null ? null : 0 };
}

/** The sources the table lists: every one but API, which shows only when something has it. */
export function sourcesToList(rows: readonly SourceConversionRow[]): LeadSource[] {
  return LEAD_SOURCES.filter((s) => s !== "api" || rows.some((r) => r.source === "api" && (r.added || r.interested || r.meetingsBooked || r.won)));
}

export interface DispositionCount {
  /** As JustCall writes it; null for calls with none. */
  disposition: string | null;
  calls: number;
}

export interface PersonAnalytics {
  period: AnalyticsPeriod;
  viewerRole: "admin" | "rep";
  person: AnalyticsPerson;
  /** The person's row (with its trend) and the team's average row (with its trend) for comparison. */
  row: AnalyticsRow;
  teamAverage: AnalyticsRow;
  weeks: TrendWeek[];
  /** The top dispositions on the person's calls in the period, most first. */
  dispositions: DispositionCount[];
  /** Calls in the period with a disposition beyond the ones listed. */
  otherDispositionCalls: number;
}

/** The trend's values for one metric (null cells are drawn empty). */
export function trendValues(key: MetricKey, trend: readonly AnalyticsCounts[], people = 1): (number | null)[] {
  return trend.map((counts) => metricValue(key, counts, people));
}

/** A metric the CRM can't count at all ("—" everywhere, no trend). */
export function isUncountedMetric(key: MetricKey): boolean {
  return key === "textsSent" || key === "textsReceived" || (key === "won" && WON_STATUS === null);
}

/**
 * The Sales Analytics export as header and rows (unit 6.5: Download CSV and
 * Send to Google Sheet both write these, and the live Sheet's Sales Analytics
 * tab): the rows as the viewer sees them, the period as two US Eastern dates.
 */
export function analyticsExportTable(rows: readonly AnalyticsRow[], period: Pick<AnalyticsPeriod, "from" | "to">): { header: string[]; rows: string[][] } {
  const metrics = METRIC_GROUPS.flatMap((g) => g.metrics);
  const header = ["Person", "Role", "Period start (ET)", "Period end (ET)", ...metrics.map(csvHeading)];
  const out = rows.map((row) => {
    const people = row.kind === "team_average" ? row.people : 1;
    const name =
      row.kind === "team_total" ? "Team total" : row.kind === "team_average" ? `Team average (of ${row.people} people)` : (row.person?.name ?? "");
    const role = row.person ? (row.person.role === "admin" ? "Admin" : "Rep") : "";
    return [name, role, period.from, period.to, ...metrics.map((key) => csvMetric(key, metricValue(key, row.counts, people)))];
  });
  return { header, rows: out };
}

/**
 * Batch 8 merge (units 4.3b and 6.5; lead-source.md 3, google-sheets.md 1 "every export"): the
 * Conversion by source table as its Download CSV (`/api/analytics/export?…&table=source`) and
 * Send to Google Sheet both write it, so the two never differ. `bySource` is already shaped by the
 * viewer's role (admins: every lead; a rep: their own leads only).
 */
export function sourceConversionExportTable(
  bySource: SourceConversion,
  period: Pick<AnalyticsPeriod, "from" | "to">,
): { header: string[]; rows: string[][] } {
  const header = ["Source", "Leads counted", "Period start (ET)", "Period end (ET)", ...SOURCE_CONVERSION_COLUMNS.map((k) => SOURCE_CONVERSION_LABELS[k])];
  const scope = bySource.scope === "own" ? "Your own leads" : "All leads";
  const cells = (counts: SourceConversionCounts) => SOURCE_CONVERSION_COLUMNS.map((k) => (counts[k] === null ? "" : String(counts[k])));
  const rows = [
    ...bySource.rows.map((row) => [LEAD_SOURCE_LABELS[row.source], scope, period.from, period.to, ...cells(row)]),
    ["Total", scope, period.from, period.to, ...cells(bySource.total)],
  ];
  return { header, rows };
}

/** The Conversion by source file's name, without ".csv" ("properlypr-conversion-by-source-2027-01-01"). */
export function sourceConversionExportName(period: Pick<AnalyticsPeriod, "from" | "to">): string {
  const range = period.from === period.to ? period.from : `${period.from}-to-${period.to}`;
  return `properlypr-conversion-by-source-${range}`;
}

/** The Sales Analytics file's name, without ".csv" ("properlypr-sales-analytics-2027-01-01-to-2027-01-07"). */
export function analyticsExportName(period: Pick<AnalyticsPeriod, "from" | "to">): string {
  const range = period.from === period.to ? period.from : `${period.from}-to-${period.to}`;
  return `properlypr-sales-analytics-${range}`;
}
