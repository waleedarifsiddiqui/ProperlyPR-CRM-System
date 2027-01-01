import type { AnalyticsPerson } from "./analytics";
import type { GoalMetric, LeaderboardView, PaceView } from "./goals";
import type { LeadStatus } from "./status-values";
import { addDays } from "./time";

/**
 * The Overview (unit 4.2; done rules docs/done/reporting.md 4, 5, 6 and 17).
 * The browser-safe half: what the server sends, the windows and the
 * in-page lists' URL. The numbers are read in src/server/overview.ts, from
 * the same functions Sales Analytics (4.3a), the Forecast (4.4), Today, the
 * Sales inbox and Goals (4.5a) use, so each number matches the page it
 * links to. Every day is a US Eastern calendar day (eastern-times.md; the
 * same choice as 4.3a and 4.5a, open questions 430 and 420).
 */

// --- Today's activity (rule 5a) --------------------------------------------------------------

export const ACTIVITY_METRICS = ["calls", "connects", "emails", "texts", "meetings"] as const;
export type ActivityMetric = (typeof ACTIVITY_METRICS)[number];

export const ACTIVITY_LABELS: Record<ActivityMetric, string> = {
  calls: "Calls",
  connects: "Connects",
  emails: "Emails sent",
  texts: "Texts",
  meetings: "Meetings booked",
};

/** What each activity number counts (shown under the block and in the Help page). */
export const ACTIVITY_DEFINITIONS: Record<ActivityMetric, string> = {
  calls: "Outgoing calls JustCall reported, by the person who made them, by the time they started.",
  connects: "Those calls that connected (JustCall's call type “answered”; older calls with no type: 30 seconds or longer).",
  emails: "Emails sent from the CRM, by the person who sent them.",
  texts: "Texts come with the SMS unit.",
  meetings: "Leads moved to Meeting booked, each lead once, by the person who moved it (or the lead's rep when no person did).",
};

/** The three windows: today so far, yesterday, and the seven days before today (for the average). */
export const ACTIVITY_WINDOWS = ["today", "yesterday", "week"] as const;
export type ActivityWindow = (typeof ACTIVITY_WINDOWS)[number];

export const WINDOW_LABELS: Record<ActivityWindow, string> = {
  today: "Today",
  yesterday: "Yesterday",
  week: "7-day average",
};

/** How many days the average covers. */
export const AVERAGE_DAYS = 7;

export interface DateWindow {
  /** First Eastern day, inclusive (YYYY-MM-DD). */
  from: string;
  /** Last Eastern day, inclusive. */
  to: string;
}

/** The windows as Eastern days, as of the Eastern day `today`. "week" is the 7 days before today (today left out). */
export function activityWindows(today: string): Record<ActivityWindow, DateWindow> {
  return {
    today: { from: today, to: today },
    yesterday: { from: addDays(today, -1), to: addDays(today, -1) },
    week: { from: addDays(today, -AVERAGE_DAYS), to: addDays(today, -1) },
  };
}

/** One metric's numbers in the three windows; `week` is the seven days' total (the average is week ÷ 7). */
export interface WindowNumbers {
  today: number;
  yesterday: number;
  week: number;
}

/** One activity cell: the numbers and where each opens (null: no list for it). */
export interface ActivityCell {
  /** Null for texts (no SMS yet): shown as "—". */
  numbers: WindowNumbers | null;
  hrefs: Record<ActivityWindow, string | null>;
}

export interface ActivityRow {
  /** Null for the team row. */
  person: AnalyticsPerson | null;
  cells: Record<ActivityMetric, ActivityCell>;
}

export interface OverviewActivity {
  /** Admins: the team's totals. Reps: their own numbers. */
  main: ActivityRow;
  /** Admins: one row per listed person (the per-rep breakdown). Null for reps. */
  people: ActivityRow[] | null;
  /** Reps: the team average per person (no links, no names). Null for admins. */
  teamAverage: Record<ActivityMetric, WindowNumbers | null> | null;
  windows: Record<ActivityWindow, DateWindow>;
}

// --- The lists behind emails, meetings and the goal numbers (rule 6) -------------------------

/**
 * The numbers no other page lists by when and by whom: the Overview lists
 * them itself (`?list=`). `emails` and `meetings` are Today's activity's
 * (Sales Analytics' definitions); `goal_meetings` and `won` are the goal and
 * leaderboard counts' (Goals' `metricCounts`: every move to Meeting booked
 * made by the person; leads moved to Won by the person, still Won and
 * outside Trash, each once per person).
 */
export const ACTIVITY_LISTS = ["emails", "meetings", "goal_meetings", "won"] as const;
export type ActivityListKind = (typeof ACTIVITY_LISTS)[number];

/** The periods a list can cover: the activity windows, and the goals' week (Monday to Sunday) and month. */
export const LIST_WINDOWS = ["today", "yesterday", "week", "this_week", "this_month"] as const;
export type ListWindow = (typeof LIST_WINDOWS)[number];

/** At most this many rows are listed; the heading keeps the full count. */
export const ACTIVITY_LIST_LIMIT = 100;

export interface ActivityListParams {
  list: ActivityListKind;
  window: ListWindow;
  /** A user id, or "team". Reps always get their own rows, whatever this says. */
  person: string;
}

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `?list=<kind>&window=<window>&person=<id>|team`, or null when there is no list to show. */
export function parseActivityListParams(source: ParamSource): ActivityListParams | null {
  const list = first(source, "list");
  if (!(ACTIVITY_LISTS as readonly string[]).includes(list ?? "")) return null;
  const windowRaw = first(source, "window") ?? "";
  const window: ListWindow = (LIST_WINDOWS as readonly string[]).includes(windowRaw) ? (windowRaw as ListWindow) : "today";
  const personRaw = (first(source, "person") ?? "").trim().toLowerCase();
  const person = UUID.test(personRaw) ? personRaw : "team";
  return { list: list as ActivityListKind, window, person };
}

/** The Overview with a list open, scrolled to it. */
export function activityListHref(params: ActivityListParams): string {
  const search = new URLSearchParams({ list: params.list, window: params.window, person: params.person });
  return `/overview?${search.toString()}#activity-list`;
}

/** Every list window as Eastern days, as of the Eastern day `today` (the goals' week starts on Monday). */
export function listWindows(today: string): Record<ListWindow, DateWindow> {
  const [y, m, d] = today.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const monday = addDays(today, -((weekday + 6) % 7));
  const nextMonth = new Date(Date.UTC(y, m, 1));
  const nextMonthStart = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, "0")}-01`;
  return {
    ...activityWindows(today),
    this_week: { from: monday, to: addDays(monday, 6) },
    this_month: { from: `${today.slice(0, 7)}-01`, to: addDays(nextMonthStart, -1) },
  };
}

export interface ActivityListRow {
  key: string;
  /** ISO instant. */
  at: string;
  /** Null when the viewer may not see the organization (a rep's own email to a lead now another rep's). */
  organization: { id: string; name: string; inTrash: boolean } | null;
  /** Who sent it or moved the lead (admins only; null for reps). */
  byName: string | null;
  /** The email's subject (emails only; null when the organization is hidden). */
  subject: string | null;
  /** The lead's deal value in cents (the Won list only; null when none). */
  value: number | null;
}

export interface ActivityList {
  params: ActivityListParams;
  /** "Emails sent yesterday by Sam", "Meetings booked in the 7 days before today, whole team". */
  title: string;
  total: number;
  /** The Won list: Σ deal value of every row (not only those listed), in cents; null for the other lists. */
  valueTotal: number | null;
  rows: ActivityListRow[];
}

// --- Pipeline by status (rule 5b) ------------------------------------------------------------

export interface PipelineNumbers {
  count: number;
  /** Σ weighted value in cents (value × the status's probability, `forecastValue`). */
  weighted: number;
  /** How many leads are behind `weighted` (a value, counted in forecasts). */
  weightedLeads: number;
}

export interface PipelineRow {
  status: LeadStatus;
  now: PipelineNumbers;
  /** The same at the end of last Sunday (US Eastern), rebuilt from the timeline (see src/server/overview.ts). */
  then: Pick<PipelineNumbers, "count" | "weighted">;
  countHref: string;
  weightedHref: string;
  /** Reps: the team average per person. Null for admins. */
  teamAverage: Pick<PipelineNumbers, "count" | "weighted"> | null;
}

export interface OverviewPipeline {
  rows: PipelineRow[];
  /** The Monday the change is counted from (the week's first Eastern day). */
  since: string;
  total: PipelineNumbers;
  /** The Organizations list behind the total count (a rep's: their own leads). */
  totalHref: string;
}

// --- Follow-up health (rule 5c) --------------------------------------------------------------

export const FOLLOW_UP_METRICS = ["overdue", "noNextStep", "unanswered"] as const;
export type FollowUpMetric = (typeof FOLLOW_UP_METRICS)[number];

export const FOLLOW_UP_LABELS: Record<FollowUpMetric, string> = {
  overdue: "Overdue steps",
  noNextStep: "Leads without a next step",
  unanswered: "Replies unanswered",
};

export interface FollowUpCell {
  n: number;
  href: string;
}

export interface FollowUpRow {
  /** Null for the Everyone row (admins) or for a rep's own row. */
  person: AnalyticsPerson | null;
  cells: Record<FollowUpMetric, FollowUpCell>;
}

export interface OverviewFollowUp {
  /** Admins: every listed person. Null for reps. */
  people: FollowUpRow[] | null;
  /** Admins: the whole team's lists (unassigned leads and work with no owner included). Reps: their own. */
  main: FollowUpRow;
  /** Reps: the team average per person. Null for admins. */
  teamAverage: Record<FollowUpMetric, number> | null;
}

// --- Goal and leaderboard (rule 5d) ----------------------------------------------------------

/** A rep's view of one team goal: the team's progress (no names) and their own count. */
export interface RepTeamGoalLine {
  metric: GoalMetric;
  label: string;
  when: string;
  target: number | null;
  total: number;
  mine: number;
  mineHref: string | null;
  average: number;
}

export type OverviewGoal = { kind: "admin"; pace: Extract<PaceView, { kind: "admin" }> } | { kind: "rep"; lines: RepTeamGoalLine[] };

export type OverviewLeaderboard =
  | { kind: "admin"; board: Extract<LeaderboardView, { kind: "admin" }>; top: Extract<LeaderboardView, { kind: "admin" }>["entries"] }
  | { kind: "rep"; board: Extract<LeaderboardView, { kind: "rep" }> };

// --- The page ---------------------------------------------------------------------------------

export interface OverviewView {
  viewerRole: "admin" | "rep";
  viewerId: string;
  /** The Eastern day the page was read on. */
  today: string;
  /** When the numbers were read (ISO). */
  readAt: string;
  /** How many people the team average divides by. */
  teamSize: number;
  activity: OverviewActivity;
  list: ActivityList | null;
  pipeline: OverviewPipeline;
  followUp: OverviewFollowUp;
  goal: OverviewGoal;
  leaderboard: OverviewLeaderboard;
}

/** How often the page reads its numbers again while open (rule 5a's "live"). */
export const OVERVIEW_REFRESH_MS = 60_000;

/** "12", "3.4" (one decimal, trailing ".0" dropped). */
export function formatAverage(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return rounded.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** "+3", "−2", "0" for a change. */
export function formatChange(n: number): string {
  if (n === 0) return "0";
  return `${n > 0 ? "+" : "−"}${Math.abs(n).toLocaleString("en-US")}`;
}
