import Link from "next/link";
import { contestSpan } from "@/lib/contests";
import { formatGoalNumber, GOAL_METRIC_INFO, ordinal, type GoalMetric } from "@/lib/goals";
import type { ScorecardGoal, ScorecardView as Card, ScorecardWeek } from "@/lib/scorecard";
import { formatShortDate } from "@/lib/time";

/**
 * The scorecard's body (unit 4.5b; done rule docs/done/reporting.md 15),
 * rendered on the server from `getScorecard`. One rep's own numbers only.
 * Sections: the needs-help flags (present only in an admin's view), the four
 * goals now with pace, the last 4 weeks against the goal then in force,
 * follow-up discipline, the daily call streak, and the contests they are in.
 * Every grid collapses to one column on a phone; the 4-week rows are four
 * narrow cells that fit a 390 px screen.
 */
export function ScorecardView({ card }: { card: Card }) {
  return (
    <div className="mt-5 space-y-4" data-scorecard={card.rep.id}>
      {card.flags.length ? (
        <section aria-label="Needs help" className="rounded-panel bg-slip-wash px-4 py-3 sm:px-5" data-needs-help>
          <h2 className="text-base font-bold">Needs help</h2>
          <ul className="mt-1 space-y-1 text-[0.9375rem]">
            {card.flags.map((flag) => (
              <li key={flag.metric} className="break-words" data-needs-help-metric={flag.metric}>
                {flag.text}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-copy">Only admins see this.</p>
        </section>
      ) : null}

      <section aria-labelledby="scorecard-goals" className="rounded-panel bg-sheet px-4 py-3 sm:px-5">
        <h2 id="scorecard-goals" className="text-base font-bold">
          Goals now
        </h2>
        <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {card.goals.map((goal) => (
            <GoalTile key={goal.metric} goal={goal} />
          ))}
        </div>
      </section>

      <section aria-labelledby="scorecard-trend" className="rounded-panel bg-sheet px-4 py-3 sm:px-5">
        <h2 id="scorecard-trend" className="text-base font-bold">
          Last 4 weeks
        </h2>
        <p className="text-sm text-copy">Each week&apos;s count against the goal in force then. Calls: the daily goals of the week&apos;s working days added up.</p>
        <WeekHeader weeks={card.weeks} />
        <ul className="divide-y divide-ruling">
          {card.trend.map((row) => (
            <li key={row.metric} className="py-2" data-scorecard-trend={row.metric}>
              <p className="text-sm font-semibold">{GOAL_METRIC_INFO[row.metric].countLabel}</p>
              {row.unavailable ? (
                <p className="text-sm text-copy">{row.unavailable}</p>
              ) : (
                <div className="mt-1 grid grid-cols-4 gap-1">
                  {row.cells.map((cell, i) => (
                    <p
                      key={card.weeks[i].from}
                      className={`rounded-chip px-1.5 py-1 text-center text-sm tabular-nums ${
                        cell.goal !== null && cell.count >= cell.goal ? "bg-wash font-semibold" : ""
                      }`}
                      data-count={cell.count}
                      data-goal={cell.goal ?? "none"}
                    >
                      {formatGoalNumber(row.metric, cell.count)}
                      <span className="block text-xs text-copy">
                        {cell.goal !== null ? `of ${formatGoalNumber(row.metric, cell.goal)}` : "no goal"}
                        {cell.ramp ? " · ramp" : ""}
                      </span>
                    </p>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="scorecard-discipline" className="rounded-panel bg-sheet px-4 py-3 sm:px-5">
        <h2 id="scorecard-discipline" className="text-base font-bold">
          Follow-up discipline
        </h2>
        <p className="text-sm text-copy">Follow-up steps marked done on time (by their due time) and late, per week.</p>
        <WeekHeader weeks={card.weeks} />
        <div className="grid grid-cols-4 gap-1" data-scorecard-discipline>
          {card.discipline.weeks.map((week, i) => (
            <p key={card.weeks[i].from} className="rounded-chip px-1.5 py-1 text-center text-sm tabular-nums" data-on-time={week.onTime} data-late={week.late}>
              {week.onTime} on time
              <span className="block text-xs text-copy">{week.late} late</span>
            </p>
          ))}
        </div>
        <dl className="mt-3 grid gap-2 border-t border-ruling pt-2 sm:grid-cols-2">
          <div>
            <dt className="text-sm text-copy">Steps overdue now</dt>
            <dd className="text-xl font-bold tabular-nums" data-overdue-now={card.discipline.overdueNow}>
              {card.discipline.overdueNow}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-copy">Leads without a next step</dt>
            <dd className="text-xl font-bold tabular-nums" data-without-next-step={card.discipline.withoutNextStep}>
              {card.discipline.withoutNextStep}
            </dd>
          </div>
        </dl>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <section aria-labelledby="scorecard-streak" className="rounded-panel bg-sheet px-4 py-3 sm:px-5">
          <h2 id="scorecard-streak" className="text-base font-bold">
            Call streak
          </h2>
          <p className="mt-1 text-2xl font-bold tabular-nums" data-streak={card.streak.days}>
            {card.streak.days}
            {card.streak.capped ? "+" : ""} {card.streak.days === 1 ? "day" : "days"}
          </p>
          <p className="text-sm text-copy">
            Working days in a row (Monday to Friday, US Eastern) on which the calls-per-day goal was hit.
            {card.streak.atRisk ? " At risk: today's goal isn't hit yet." : ""}
            {card.callGoal === null ? " No calls-per-day goal today." : ""}
          </p>
        </section>

        <section aria-labelledby="scorecard-contests" className="rounded-panel bg-sheet px-4 py-3 sm:px-5">
          <h2 id="scorecard-contests" className="text-base font-bold">
            Contests
          </h2>
          {card.contests.length === 0 ? (
            <p className="mt-1 text-sm text-copy">Not in any contest now.</p>
          ) : (
            <ul className="mt-1 divide-y divide-ruling">
              {card.contests.map((contest) => (
                <li key={contest.id} className="py-2" data-scorecard-contest={contest.id}>
                  <p className="font-semibold break-words">{contest.name}</p>
                  <p className="text-sm text-copy">
                    {GOAL_METRIC_INFO[contest.metric].countLabel}, {contestSpan(contest.startsOn, contest.endsOn)} (US Eastern)
                  </p>
                  <p className="text-sm">
                    {contest.phase === "upcoming"
                      ? `Starts ${formatShortDate(contest.startsOn)} · ${contest.size} reps`
                      : contest.unavailable
                        ? contest.unavailable
                        : `${ordinal(contest.rank ?? contest.size)} of ${contest.size} · ${formatGoalNumber(contest.metric, contest.count ?? 0)} so far`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function WeekHeader({ weeks }: { weeks: ScorecardWeek[] }) {
  return (
    <div className="mt-2 grid grid-cols-4 gap-1 text-center text-xs font-semibold text-copy" aria-hidden="true">
      {weeks.map((week) => (
        <span key={week.from}>{week.current ? "This week" : `Wk of ${formatShortDate(week.from)}`}</span>
      ))}
    </div>
  );
}

function targetText(metric: GoalMetric, target: number): string {
  const info = GOAL_METRIC_INFO[metric];
  return info.money ? formatGoalNumber(metric, target) : `${formatGoalNumber(metric, target)} ${target === 1 ? info.one : info.many}`;
}

function GoalTile({ goal }: { goal: ScorecardGoal }) {
  return (
    <div className="min-w-0 rounded-chip border border-ruling px-3 py-2" data-scorecard-goal={goal.metric}>
      <p className="text-sm text-copy">{goal.label}</p>
      {goal.ramp ? (
        <p className="text-xs font-semibold" data-ramp={goal.ramp.week}>
          {goal.ramp.text}
        </p>
      ) : null}
      {goal.unavailable ? (
        <p className="mt-1 text-sm font-semibold text-copy">{goal.unavailable}</p>
      ) : goal.target === null ? (
        <p className="mt-1 text-sm text-copy">
          No goal · {formatGoalNumber(goal.metric, goal.done)} {goal.when}
        </p>
      ) : (
        <>
          <p className="mt-1 text-base font-semibold tabular-nums">Goal {targetText(goal.metric, goal.target)}</p>
          {goal.pace ? (
            <p className="text-sm" data-pace-state={goal.pace.state}>
              {goal.pace.text}
            </p>
          ) : null}
          {goal.pace ? (
            goal.href ? (
              <Link href={goal.href} className="text-sm text-copy tabular-nums underline-offset-2 hover:underline">
                {goal.pace.progress}
              </Link>
            ) : (
              <p className="text-sm text-copy tabular-nums">{goal.pace.progress}</p>
            )
          ) : null}
        </>
      )}
    </div>
  );
}
