import { GOAL_METRIC_INFO, formatGoalNumber, periodRange, workingDaysIntoWeek, type GoalMetric } from "./goals";
import { addDays, daysBetween } from "./time";

/**
 * Unit 4.5b (done rule docs/done/reporting.md 15), the pure part of ramp
 * goals and the needs-help flag (safe in the browser). The server half is in
 * src/server/goals.ts (`goalFor` reads `goal_ramps` first) and
 * src/server/scorecard.ts.
 *
 * A ramp: for one rep, a reduced target per metric for N weeks from a start
 * date (US Eastern). While a date is in [startsOn, endsOn) the ramp's target
 * is the rep's goal for that metric; the normal goal applies before and after.
 */

/** The longest ramp an admin can set. */
export const RAMP_MAX_WEEKS = 26;
/** How far back or ahead a ramp may start (days from today, US Eastern). */
export const RAMP_START_WINDOW_DAYS = 183;

export interface RampEntry {
  target: number;
  /** YYYY-MM-DD, Eastern. */
  startsOn: string;
  /** Exclusive. */
  endsOn: string;
  weeks: number;
  /** ISO instant the row was written (the latest written wins where two overlap). */
  createdAt: string;
}

/** The ramp in force for one rep and metric on `onDate`, or null. */
export function rampAt<T extends RampEntry>(ramps: readonly T[], onDate: string): T | null {
  let best: T | null = null;
  for (const ramp of ramps) {
    if (ramp.startsOn > onDate || ramp.endsOn <= onDate) continue;
    if (!best || ramp.createdAt > best.createdAt) best = ramp;
  }
  return best;
}

/** Which week of the ramp `onDate` falls in: 1 on the start date and the six days after it. */
export function rampWeek(startsOn: string, onDate: string): number {
  return Math.floor(daysBetween(startsOn, onDate) / 7) + 1;
}

/** What Today, the leaderboard and the scorecard show beside a ramp goal. */
export interface RampLabel {
  week: number;
  weeks: number;
  /** "Ramp goal (week 2 of 6)". */
  text: string;
}

export function rampLabel(ramp: Pick<RampEntry, "startsOn" | "weeks">, onDate: string): RampLabel {
  const week = Math.min(ramp.weeks, Math.max(1, rampWeek(ramp.startsOn, onDate)));
  return { week, weeks: ramp.weeks, text: `Ramp goal (week ${week} of ${ramp.weeks})` };
}

/** The ramp's exclusive end for its start and length. */
export function rampEnd(startsOn: string, weeks: number): string {
  return addDays(startsOn, weeks * 7);
}

/** A ramp's length typed on Settings: a whole number of weeks, 1 to 26. */
export function parseRampWeeks(input: unknown): { ok: true; weeks: number } | { ok: false; error: string } {
  const text = typeof input === "number" ? String(input) : typeof input === "string" ? input.trim() : "";
  if (!/^\d+$/.test(text)) return { ok: false, error: "Enter the number of weeks, 1 to 26." };
  const weeks = Number(text);
  if (weeks < 1 || weeks > RAMP_MAX_WEEKS) return { ok: false, error: "Enter the number of weeks, 1 to 26." };
  return { ok: true, weeks };
}

/** A YYYY-MM-DD date that exists on the calendar. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// --- Needs help (reporting.md 15: "a rep under 60% of pace by mid-period is flagged to admins only") ---

/** The share of pace under which a rep is flagged. */
export const NEEDS_HELP_SHARE = 0.6;

export interface NeedsHelp {
  metric: GoalMetric;
  done: number;
  target: number;
  /** 60% of where the rep should be by today, rounded up: the count that clears the flag. */
  threshold: number;
}

function daysInMonth(date: string): number {
  const range = periodRange("month", date);
  return daysBetween(range.from, range.to);
}

/**
 * Whether a rep under this goal is behind enough to flag, computed live:
 * - weekly goals from Wednesday (US Eastern) to Sunday: pace by working day k
 *   of 5 is goal × k / 5 (Saturday and Sunday count 5, as `paceFor`);
 * - monthly goals from the 15th: pace is goal × day / days in the month;
 * - daily goals never (there is no mid-period), nor metrics the CRM can't
 *   count yet.
 * Flagged when the count is under 60% of that pace. `threshold` is 60% of
 * pace rounded up, so "2 of 10, 60% pace is 4" means 4 clears it.
 */
export function needsHelp(metric: GoalMetric, target: number, done: number, today: string): NeedsHelp | null {
  const info = GOAL_METRIC_INFO[metric];
  if (info.unavailable || target <= 0) return null;
  let pace: number;
  if (info.period === "week") {
    const k = workingDaysIntoWeek(today);
    // Wednesday is working day 3; the weekend counts as 5 (past mid-week).
    if (k < 3) return null;
    pace = (target * k) / 5;
  } else if (info.period === "month") {
    const day = Number(today.slice(8, 10));
    if (day < 15) return null;
    pace = (target * day) / daysInMonth(today);
  } else {
    return null;
  }
  const exact = pace * NEEDS_HELP_SHARE;
  if (done >= exact) return null;
  return { metric, done, target, threshold: Math.ceil(exact - 1e-9) };
}

/** "Ali is behind on meetings booked this week: 2 of 10, 60% pace is 4". */
export function needsHelpText(name: string, flag: NeedsHelp): string {
  const info = GOAL_METRIC_INFO[flag.metric];
  const when = info.period === "week" ? "this week" : "this month";
  const n = (value: number) => formatGoalNumber(flag.metric, value);
  return `${name} is behind on ${info.countLabel.toLowerCase()} ${when}: ${n(flag.done)} of ${n(flag.target)}, 60% pace is ${n(flag.threshold)}`;
}

/** One flag as the server sends it to an admin. */
export interface NeedsHelpFlag extends NeedsHelp {
  userId: string;
  name: string;
  text: string;
  /** The rep's scorecard. */
  href: string;
}
