import type { ContestResult, ContestStanding } from "./contest-values";
import { isCalendarDate } from "./goal-ramps";
import { GOAL_METRIC_INFO, isGoalMetric, type GoalMetric } from "./goals";
import { addDays, daysBetween, formatShortDate } from "./time";

export type { ContestResult, ContestStanding } from "./contest-values";

/**
 * Unit 4.5b (done rule docs/done/reporting.md 14): contests, the pure part
 * (safe in the browser). The server half is src/server/contests.ts.
 *
 * A contest runs on one of the four goal metrics, counted exactly as 4.5a
 * counts it (src/server/goals.ts), over its dates: US Eastern calendar days,
 * start and end inclusive, at most 92 days.
 */

export const CONTEST_NAME_MAX = 80;
/** The longest contest, in days (start and end inclusive). */
export const CONTEST_MAX_DAYS = 92;
/** How long "Contest over" stays on Today after the end date. */
export const CONTEST_OVER_DAYS = 7;
/** How far back or ahead a contest may start (days from today, US Eastern). */
export const CONTEST_START_WINDOW_DAYS = 366;

/** Where a contest is on `today` (US Eastern). */
export type ContestPhase = "upcoming" | "running" | "over" | "cancelled";

export function contestPhase(contest: { startsOn: string; endsOn: string; cancelled: boolean }, today: string): ContestPhase {
  if (contest.cancelled) return "cancelled";
  if (today < contest.startsOn) return "upcoming";
  if (today <= contest.endsOn) return "running";
  return "over";
}

export interface ContestInput {
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  participantIds: string[];
}

/**
 * What an admin typed on Settings → Contests, checked: a name (1 to 80
 * characters), one of the four metrics, start and end dates (end on or after
 * start, at most 92 days, start within a year of today) and at least two
 * participants. Whether each participant is an approved rep is checked on the
 * server.
 */
export function parseContestInput(input: unknown, today: string): { ok: true; value: ContestInput } | { ok: false; error: string } {
  const raw = (input ?? {}) as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim().replace(/\s+/g, " ") : "";
  if (!name) return { ok: false, error: "Give the contest a name." };
  if (name.length > CONTEST_NAME_MAX) return { ok: false, error: `Keep the name to ${CONTEST_NAME_MAX} characters.` };
  if (!isGoalMetric(raw.metric)) return { ok: false, error: "Choose what the contest counts." };
  if (!isCalendarDate(raw.startsOn)) return { ok: false, error: "Choose a start date." };
  if (!isCalendarDate(raw.endsOn)) return { ok: false, error: "Choose an end date." };
  const startsOn = raw.startsOn;
  const endsOn = raw.endsOn;
  if (endsOn < startsOn) return { ok: false, error: "The end date is before the start date." };
  if (daysBetween(startsOn, endsOn) + 1 > CONTEST_MAX_DAYS) return { ok: false, error: `A contest can last at most ${CONTEST_MAX_DAYS} days.` };
  if (Math.abs(daysBetween(today, startsOn)) > CONTEST_START_WINDOW_DAYS) {
    return { ok: false, error: "Choose a start date within a year of today." };
  }
  const ids = Array.isArray(raw.participantIds) ? raw.participantIds.filter((id): id is string => typeof id === "string") : [];
  const participantIds = [...new Set(ids)];
  if (participantIds.length < 2) return { ok: false, error: "Choose at least two reps." };
  return { ok: true, value: { name, metric: raw.metric, startsOn, endsOn, participantIds } };
}

/** "Jan 4 – Jan 10" or "Jan 4" for a one-day contest. */
export function contestSpan(startsOn: string, endsOn: string): string {
  return startsOn === endsOn ? formatShortDate(startsOn) : `${formatShortDate(startsOn)} – ${formatShortDate(endsOn)}`;
}

/** "Day 3 of 7". */
export function contestDayText(startsOn: string, endsOn: string, today: string): string {
  return `Day ${daysBetween(startsOn, today) + 1} of ${daysBetween(startsOn, endsOn) + 1}`;
}

function names(list: readonly string[]): string {
  if (list.length <= 1) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** The leaders: everyone ranked first with more than zero. */
export function contestLeaders(standings: readonly ContestStanding[]): ContestStanding[] {
  return standings.filter((s) => s.rank === 1 && s.count > 0);
}

/**
 * The leader's margin while a contest runs: "Sara leads by 3", "Sara and Ali
 * are tied for the lead", "No one has scored yet".
 */
export function contestMarginText(metric: GoalMetric, standings: readonly ContestStanding[]): string {
  const leaders = contestLeaders(standings);
  if (leaders.length === 0) return "No one has scored yet.";
  if (leaders.length > 1) return `${names(leaders.map((l) => l.name))} are tied for the lead.`;
  const next = standings.find((s) => s.rank > 1);
  const margin = leaders[0].count - (next?.count ?? 0);
  const info = GOAL_METRIC_INFO[metric];
  const amount = info.money ? `$${margin.toLocaleString("en-US")}` : `${margin.toLocaleString("en-US")} ${margin === 1 ? info.one : info.many}`;
  return `${leaders[0].name} leads by ${amount}.`;
}

/**
 * The closing line: "Contest over: Sara won March calls", "Contest over: Sara
 * and Ali tied in March calls", "Contest over: no one scored in March calls".
 */
export function contestOverText(name: string, result: ContestResult): string {
  const leaders = contestLeaders(result.standings);
  if (leaders.length === 0) return `Contest over: no one scored in ${name}`;
  if (leaders.length > 1) return `Contest over: ${names(leaders.map((l) => l.name))} tied in ${name}`;
  return `Contest over: ${leaders[0].name} won ${name}`;
}

/** The last day "Contest over" shows on Today. */
export function contestOverUntil(endsOn: string): string {
  return addDays(endsOn, CONTEST_OVER_DAYS);
}

// --- What the server sends (src/server/contests.ts) ---------------------------------------

export interface ContestTodayRunning {
  id: string;
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  /** "Day 3 of 7". */
  day: string;
  unavailable: string | null;
  standings: ContestStanding[];
  margin: string;
}

export interface ContestTodayOver {
  id: string;
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  text: string;
  standings: ContestStanding[];
}

/**
 * Today's contests for the signed-in person: admins see every running
 * contest and every one that ended in the last 7 days; a rep only those they
 * are in (a rep who is in none sees nothing). `viewerId` marks the
 * participant's own line.
 */
export interface ContestTodayView {
  today: string;
  viewerId: string;
  running: ContestTodayRunning[];
  over: ContestTodayOver[];
}

export interface ContestSettingsItem {
  id: string;
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  phase: ContestPhase;
  participants: { id: string; name: string }[];
  createdByName: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelledByName: string | null;
  /** Frozen standings (over, or cancelled while running). */
  result: ContestResult | null;
  /** Live standings while it runs. */
  standings: ContestStanding[] | null;
}

export interface ContestsSettingsView {
  today: string;
  /** Approved reps, the people a contest can have. */
  reps: { id: string; name: string }[];
  /** Upcoming and running, soonest end first. */
  current: ContestSettingsItem[];
  /** Over and cancelled, newest first, kept for ever. */
  history: ContestSettingsItem[];
}

/** One contest a rep is in, on their scorecard: their own place only. */
export interface ScorecardContest {
  id: string;
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  phase: "upcoming" | "running";
  size: number;
  /** While it runs. */
  rank: number | null;
  count: number | null;
  unavailable: string | null;
}
