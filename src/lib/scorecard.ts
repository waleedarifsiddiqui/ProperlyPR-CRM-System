import type { ScorecardContest } from "./contests";
import type { NeedsHelpFlag, RampLabel } from "./goal-ramps";
import type { GoalMetric, Pace, Streak } from "./goals";

/**
 * Unit 4.5b (done rule docs/done/reporting.md 15): the per-rep scorecard for
 * 1-on-1s, as src/server/scorecard.ts sends it to /leaderboard/[userId].
 * Everything in it is the one rep's own numbers; the needs-help flags are
 * only filled in for an admin.
 */

export interface ScorecardGoal {
  metric: GoalMetric;
  label: string;
  unavailable: string | null;
  /** The goal in force today (a ramp goal while it lasts); null: none set. */
  target: number | null;
  ramp: RampLabel | null;
  /** The count in the current period (today, this week, this month). */
  done: number;
  /** "today", "this week", "this month". */
  when: string;
  pace: Pace | null;
  href: string | null;
}

export interface ScorecardWeek {
  /** The Monday (US Eastern). */
  from: string;
  /** The last day counted: the Sunday, or today in the current week. */
  to: string;
  current: boolean;
}

export interface ScorecardTrendCell {
  count: number;
  /**
   * The goal then in force, for the week: calls, the sum of each working
   * day's calls-per-day goal (so far in the current week); meetings, the
   * weekly goal on the week's last day counted. Null: no goal then.
   */
  goal: number | null;
  /** A ramp goal applied on some day of the week. */
  ramp: boolean;
}

export interface ScorecardTrendRow {
  metric: GoalMetric;
  label: string;
  unavailable: string | null;
  /** Oldest week first, matching `ScorecardView.weeks`. */
  cells: ScorecardTrendCell[];
}

export interface ScorecardDisciplineWeek {
  /** Follow-up steps (not custom tasks) marked done at or before their due time. */
  onTime: number;
  /** Marked done after their due time. */
  late: number;
}

export interface ScorecardDiscipline {
  /** Oldest week first, matching `ScorecardView.weeks`. */
  weeks: ScorecardDisciplineWeek[];
  /** Open steps (not custom tasks) the rep owns that are past their due time now. */
  overdueNow: number;
  /** The rep's leads that owe nothing next now (the shared obligation), outside Trash, Closed for now and Never called. */
  withoutNextStep: number;
}

export interface ScorecardView {
  today: string;
  rep: { id: string; name: string };
  /** The viewer is an admin (the flags are filled in only then). */
  admin: boolean;
  /** The viewer is the rep. */
  self: boolean;
  goals: ScorecardGoal[];
  weeks: ScorecardWeek[];
  trend: ScorecardTrendRow[];
  discipline: ScorecardDiscipline;
  streak: Streak;
  callGoal: number | null;
  contests: ScorecardContest[];
  /** Admins only (reporting.md 15: "flagged to admins only"); always empty for the rep. */
  flags: NeedsHelpFlag[];
}

/** The scorecard's address (under the Leaderboard's navigation entry). */
export function scorecardHref(userId: string): string {
  return `/leaderboard/${encodeURIComponent(userId)}`;
}
