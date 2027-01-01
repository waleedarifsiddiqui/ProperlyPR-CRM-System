import type { GoalMetric, GoalScope } from "./goal-values";
import type { NeedsHelpFlag, RampLabel } from "./goal-ramps";
import { addDays } from "./time";

export { GOAL_METRICS, GOAL_SCOPES, isGoalMetric, isGoalScope, type GoalMetric, type GoalScope } from "./goal-values";

/**
 * Unit 4.5a (done rules docs/done/reporting.md 11–13): goals, pace,
 * leaderboard and streaks, the pure part (safe in the browser). The server
 * half, which reads the stored rows, is src/server/goals.ts.
 *
 * Every period is counted in **US Eastern** calendar days (src/lib/time.ts,
 * the same day boundary Today uses): "today" is the Eastern date, "this week"
 * runs Monday to Sunday, "this month" the Eastern calendar month. Working
 * days (pace through the week, streaks) are Monday to Friday, Eastern.
 */

export type GoalPeriod = "day" | "week" | "month";

export interface GoalMetricInfo {
  /** Settings and the leaderboard: "Calls per day". */
  label: string;
  /** The count it measures, for a board or a total: "Calls made". */
  countLabel: string;
  /** One thing counted, and several: "call" / "calls". */
  one: string;
  many: string;
  period: GoalPeriod;
  /** The highest target Settings accepts. */
  max: number;
  /**
   * Null when the CRM can count it. Otherwise why not, shown instead of a
   * number (the metric then counts nothing): there is no Won status yet, and
   * revenue needs deal values (unit 4.1), which aren't on staging.
   */
  unavailable: string | null;
  money: boolean;
}

export const GOAL_METRIC_INFO: Record<GoalMetric, GoalMetricInfo> = {
  calls_per_day: {
    label: "Calls per day",
    countLabel: "Calls made",
    one: "call",
    many: "calls",
    period: "day",
    max: 1000,
    unavailable: null,
    money: false,
  },
  meetings_per_week: {
    label: "Meetings booked per week",
    countLabel: "Meetings booked",
    one: "meeting",
    many: "meetings",
    period: "week",
    max: 500,
    unavailable: null,
    money: false,
  },
  deals_won_per_month: {
    label: "Deals won per month",
    countLabel: "Deals won",
    one: "deal",
    many: "deals",
    period: "month",
    max: 1000,
    unavailable: "Needs a Won status (not in the CRM yet)",
    money: false,
  },
  revenue_per_month: {
    label: "Revenue per month",
    countLabel: "Revenue",
    one: "dollar",
    many: "dollars",
    period: "month",
    max: 100_000_000,
    unavailable: "Needs deal values (4.1)",
    money: true,
  },
};

/** The leaderboard's periods (reporting.md 13: "today / this week / this month"). */
export const LEADERBOARD_PERIODS = ["today", "week", "month"] as const;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];

export const LEADERBOARD_PERIOD_LABEL: Record<LeaderboardPeriod, string> = {
  today: "Today",
  week: "This week",
  month: "This month",
};

export function isLeaderboardPeriod(value: unknown): value is LeaderboardPeriod {
  return typeof value === "string" && (LEADERBOARD_PERIODS as readonly string[]).includes(value);
}

/** With no admin choice saved. */
export const DEFAULT_LEADERBOARD_METRIC: GoalMetric = "calls_per_day";

// --- Eastern calendar periods ---------------------------------------------------------------

/** 0 Sunday … 6 Saturday, for a YYYY-MM-DD date. */
function weekday(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Monday to Friday. */
export function isWorkingDay(date: string): boolean {
  const day = weekday(date);
  return day >= 1 && day <= 5;
}

/** The working day before `date` (Friday before a Monday). */
export function previousWorkingDay(date: string): string {
  let day = addDays(date, -1);
  while (!isWorkingDay(day)) day = addDays(day, -1);
  return day;
}

/** The Monday of the week (Monday to Sunday) containing `date`. */
export function weekStart(date: string): string {
  return addDays(date, -((weekday(date) + 6) % 7));
}

/** The first day of the month containing `date`. */
export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function nextMonthStart(date: string): string {
  const [y, m] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/** Eastern calendar dates [from, to): the day, the week (Monday to Sunday) or the month containing `today`. */
export interface DateRange {
  from: string;
  /** Exclusive. */
  to: string;
}

export function periodRange(period: GoalPeriod, today: string): DateRange {
  if (period === "day") return { from: today, to: addDays(today, 1) };
  if (period === "week") {
    const from = weekStart(today);
    return { from, to: addDays(from, 7) };
  }
  return { from: monthStart(today), to: nextMonthStart(today) };
}

export function leaderboardRange(period: LeaderboardPeriod, today: string): DateRange {
  return periodRange(period === "today" ? "day" : period, today);
}

/** Working days of the week reached by `today`: Monday 1 … Friday 5; Saturday and Sunday 5 (the week's work is done). */
export function workingDaysIntoWeek(today: string): number {
  const day = weekday(today);
  return day === 0 || day === 6 ? 5 : day;
}

// --- Goal history ---------------------------------------------------------------------------

export interface GoalHistoryEntry {
  target: number | null;
  /** YYYY-MM-DD, Eastern. */
  effectiveFrom: string;
  /** ISO instant the row was written. */
  createdAt: string;
}

/**
 * The goal in force on `onDate` (reporting.md 11: "past months read
 * correctly"): the entry with the latest `effectiveFrom` on or before the
 * date, the latest written first among entries of the same date. Null: no
 * goal then (none set yet, or removed).
 */
export function goalAt(history: readonly GoalHistoryEntry[], onDate: string): number | null {
  let best: GoalHistoryEntry | null = null;
  for (const entry of history) {
    if (entry.effectiveFrom > onDate) continue;
    if (
      !best ||
      entry.effectiveFrom > best.effectiveFrom ||
      (entry.effectiveFrom === best.effectiveFrom && entry.createdAt > best.createdAt)
    ) {
      best = entry;
    }
  }
  return best?.target ?? null;
}

/**
 * A target typed on Settings: a whole number from 1 to the metric's maximum
 * (revenue in whole US dollars; "$", commas and spaces are ignored). Empty
 * means "remove the goal" (null).
 */
export function parseGoalTarget(metric: GoalMetric, input: unknown): { ok: true; target: number | null } | { ok: false; error: string } {
  const info = GOAL_METRIC_INFO[metric];
  if (input === null || input === undefined) return { ok: true, target: null };
  if (typeof input !== "string" && typeof input !== "number") return { ok: false, error: "Enter a whole number." };
  const text = String(input).replace(/[\s,$]/g, "");
  if (text === "") return { ok: true, target: null };
  if (!/^\d+$/.test(text)) return { ok: false, error: "Enter a whole number, or leave it empty to remove the goal." };
  const target = Number(text);
  if (target < 1) return { ok: false, error: "Enter 1 or more, or leave it empty to remove the goal." };
  if (target > info.max) return { ok: false, error: `Enter at most ${formatGoalNumber(metric, info.max)}.` };
  return { ok: true, target };
}

// --- Pace (reporting.md 12) -----------------------------------------------------------------

export type PaceState = "met" | "behind" | "on_track" | "progress";

export interface Pace {
  state: PaceState;
  done: number;
  target: number;
  /** How many more today to stay on track (daily and weekly goals, when behind); 0 otherwise. */
  more: number;
  /** The line shown: "17 more calls today to stay on track". */
  text: string;
  /** The count against the goal: "3 of 20 calls today". */
  progress: string;
}

function plural(metric: GoalMetric, n: number): string {
  const info = GOAL_METRIC_INFO[metric];
  return n === 1 ? info.one : info.many;
}

/** A number as the metric shows it: "1,200" or "$12,500". */
export function formatGoalNumber(metric: GoalMetric, n: number): string {
  const text = Math.round(n).toLocaleString("en-US");
  return GOAL_METRIC_INFO[metric].money ? `$${text}` : text;
}

/** "3 of 20 calls today" / "2 of 5 meetings this week" / "$0 of $50,000 this month". */
function progressText(metric: GoalMetric, done: number, target: number): string {
  const info = GOAL_METRIC_INFO[metric];
  const when = info.period === "day" ? "today" : info.period === "week" ? "this week" : "this month";
  const thing = info.money ? "" : ` ${plural(metric, target)}`;
  return `${formatGoalNumber(metric, done)} of ${formatGoalNumber(metric, target)}${thing} ${when}`;
}

/**
 * The pace line for one goal on `today`:
 * - daily (calls): goal − done so far, "N more calls today to stay on track", or "Goal met";
 * - weekly (meetings): against a straight line through the working week, by
 *   working day k of 5 (Saturday and Sunday count as 5) expected ⌈goal × k / 5⌉;
 *   behind it, "N more meetings today to stay on track" ("N short of this week's goal" on
 *   Saturday and Sunday); at or past it, "On track";
 * - monthly: "N of M this month" (or "Goal met").
 */
export function paceFor(metric: GoalMetric, target: number, done: number, today: string): Pace {
  const period = GOAL_METRIC_INFO[metric].period;
  const progress = progressText(metric, done, target);
  if (done >= target) return { state: "met", done, target, more: 0, text: "Goal met", progress };
  if (period === "month") return { state: "progress", done, target, more: 0, text: progress, progress };
  const expected = period === "day" ? target : Math.ceil((target * workingDaysIntoWeek(today)) / 5);
  const more = Math.max(0, expected - done);
  if (more === 0) return { state: "on_track", done, target, more: 0, text: "On track", progress };
  if (period === "week" && !isWorkingDay(today)) {
    // Saturday and Sunday: the working week is over, so there is no "today" to catch up in.
    return { state: "behind", done, target, more, text: `${formatGoalNumber(metric, more)} short of this week's goal`, progress };
  }
  return {
    state: "behind",
    done,
    target,
    more,
    text: `${formatGoalNumber(metric, more)} more ${plural(metric, more)} today to stay on track`,
    progress,
  };
}

// --- Streaks (reporting.md 13) --------------------------------------------------------------

/** How far back a streak is counted (working days); a longer one reads "260+". */
export const STREAK_MAX_DAYS = 260;

export interface Streak {
  /** Consecutive working days on which the daily call goal was hit, counted back from today. */
  days: number;
  /** Today is a working day and its goal is already hit (so it is in `days`). */
  todayMet: boolean;
  /** Today is a working day, its goal isn't hit yet and there is a streak to lose when the day ends. */
  atRisk: boolean;
  /** `days` reached STREAK_MAX_DAYS. */
  capped: boolean;
}

/**
 * The daily call streak: consecutive working days (Monday to Friday, Eastern)
 * on which the calls made reached the calls-per-day goal in force that day,
 * counted back from today. Today counts once its goal is hit; until then the
 * streak runs to the working day before and is "at risk" until the day ends.
 * A working day with no goal in force, or under it, ends the streak.
 * Weekends neither count nor break it.
 */
export function computeStreak(
  today: string,
  callsOn: (date: string) => number,
  goalOn: (date: string) => number | null,
): Streak {
  let days = 0;
  let todayMet = false;
  const todayWorks = isWorkingDay(today);
  const todayGoal = todayWorks ? goalOn(today) : null;
  if (todayWorks) {
    const goal = todayGoal;
    if (goal !== null && callsOn(today) >= goal) {
      todayMet = true;
      days = 1;
    }
  }
  let day = previousWorkingDay(today);
  while (days < STREAK_MAX_DAYS) {
    const goal = goalOn(day);
    if (goal === null || callsOn(day) < goal) break;
    days += 1;
    day = previousWorkingDay(day);
  }
  // At risk only while there is a goal to hit today (none today: the streak simply ends at yesterday).
  return { days, todayMet, atRisk: todayGoal !== null && !todayMet && days > 0, capped: days >= STREAK_MAX_DAYS };
}

/** The first date a streak can reach back to (the oldest working day it may look at), for the query's window. */
export function streakWindowStart(today: string): string {
  // 260 working days is 52 weeks; a few days more covers the week it starts in.
  return addDays(today, -(Math.ceil(STREAK_MAX_DAYS / 5) * 7 + 7));
}

// --- Leaderboard (reporting.md 13) ----------------------------------------------------------

/** "1st", "2nd", "3rd", "4th", "11th", "22nd". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/**
 * Ranks for a board, highest first; equal numbers share a rank and the next
 * one skips (1, 2, 2, 4). Ties are listed by name.
 */
export function rankBoard<T extends { count: number; name: string }>(rows: readonly T[]): (T & { rank: number })[] {
  const sorted = [...rows].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  let rank = 0;
  return sorted.map((row, index) => {
    if (index === 0 || row.count !== sorted[index - 1].count) rank = index + 1;
    return { ...row, rank };
  });
}


// --- What the server sends (src/server/goals.ts) --------------------------------------------

export interface MyGoalLine {
  metric: GoalMetric;
  label: string;
  /** Why the CRM can't count it yet, instead of a pace. */
  unavailable: string | null;
  target: number;
  /** Null when unavailable. */
  pace: Pace | null;
  href: string | null;
  /** Unit 4.5b: the goal is a ramp goal ("Ramp goal (week 2 of 6)"). */
  ramp: RampLabel | null;
}

export interface TeamGoalLine {
  metric: GoalMetric;
  label: string;
  unavailable: string | null;
  /** "today", "this week", "this month". */
  when: string;
  /** The team row's goal in force today; null: no team goal set. */
  target: number | null;
  /** The sum of the active reps' counts. */
  total: number;
  href: string | null;
  /** Each active rep's count and share (of the team goal, or of the total when there is none). */
  reps: { id: string; name: string; count: number; goal: number | null; href: string | null; ramp: RampLabel | null }[];
}

export type PaceView =
  | { kind: "rep"; today: string; lines: MyGoalLine[]; streak: Streak | null; callGoal: number | null }
  | { kind: "admin"; today: string; lines: TeamGoalLine[]; flags: NeedsHelpFlag[] };

export interface LeaderboardEntry {
  rank: number;
  id: string;
  name: string;
  count: number;
  href: string | null;
  /** Unit 4.5b: on a ramp for this metric today (the board still ranks raw counts). */
  ramp: RampLabel | null;
}

export interface LeaderboardBase {
  period: LeaderboardPeriod;
  metric: GoalMetric;
  /** The admins' default (Settings). */
  defaultMetric: GoalMetric;
  range: DateRange;
  unavailable: string | null;
  /** Active reps on the board. */
  size: number;
  /** The team average (total ÷ active reps), one decimal. */
  average: number;
  total: number;
}

/**
 * Admins: every active rep, ranked, with names. A rep: only their own rank,
 * their number and the team average (reporting.md 4 and 13: no other names
 * or numbers leave the server). `me` is null for someone not on the board
 * (not an active rep).
 */
export type LeaderboardView =
  | (LeaderboardBase & { kind: "admin"; entries: LeaderboardEntry[] })
  | (LeaderboardBase & { kind: "rep"; me: { id: string; rank: number; count: number; href: string | null; ramp: RampLabel | null } | null });

export interface GoalCellEntry {
  id: string;
  target: number | null;
  effectiveFrom: string;
  setByName: string | null;
  createdAt: string;
}

export interface GoalCellView {
  /** The goal in force today; null: none. */
  target: number | null;
  /** The date the goal in force applies from (null: never set). */
  since: string | null;
  /** Newest first. */
  history: GoalCellEntry[];
}

export interface GoalsSettingsRow {
  scope: GoalScope;
  /** Null for the team row. */
  userId: string | null;
  name: string;
  cells: Record<GoalMetric, GoalCellView>;
  /** Unit 4.5b: the rep's ramps, newest first (empty for the team row). */
  ramps: RampView[];
  /** Unit 4.5b: the rep's approval date (Eastern), the ramp form's default start; null when not stored. */
  approvedOn: string | null;
}

/** Unit 4.5b: one ramp goal row, as Settings lists it. */
export interface RampView {
  id: string;
  metric: GoalMetric;
  target: number;
  startsOn: string;
  /** Exclusive. */
  endsOn: string;
  weeks: number;
  /** "current" while today is in it; "upcoming" before; "ended" after (or ended early). */
  state: "current" | "upcoming" | "ended";
  /** "Ramp goal (week 2 of 6)" while current. */
  label: string | null;
  setByName: string | null;
  createdAt: string;
  endedEarly: boolean;
}

export interface GoalsSettingsView {
  today: string;
  rows: GoalsSettingsRow[];
  leaderboardMetric: GoalMetric;
  /** Unit 4.5b (reporting.md 16): the team's celebration notifications are on. */
  celebrationsEnabled: boolean;
}
