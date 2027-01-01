/**
 * Unit 4.5a (done rule docs/done/reporting.md 11): the goal scopes and the
 * four quotas the user chose ("Calls per day", "Meetings booked per week",
 * "Deals won per month", "Revenue per month"), as stored in `goals.scope` and
 * `goals.metric`. Kept free of imports so the Drizzle schema and client
 * components can both use it (as src/lib/status-values.ts).
 */

export const GOAL_SCOPES = ["team", "rep"] as const;
export type GoalScope = (typeof GOAL_SCOPES)[number];

export const GOAL_METRICS = ["calls_per_day", "meetings_per_week", "deals_won_per_month", "revenue_per_month"] as const;
export type GoalMetric = (typeof GOAL_METRICS)[number];

export function isGoalMetric(value: unknown): value is GoalMetric {
  return typeof value === "string" && (GOAL_METRICS as readonly string[]).includes(value);
}

export function isGoalScope(value: unknown): value is GoalScope {
  return typeof value === "string" && (GOAL_SCOPES as readonly string[]).includes(value);
}
