import { contestSpan, type ContestStanding, type ContestTodayView } from "@/lib/contests";
import { formatGoalNumber, GOAL_METRIC_INFO, ordinal, type GoalMetric } from "@/lib/goals";

/**
 * Unit 4.5b (done rule docs/done/reporting.md 14): contests on Today, under
 * the goals block. Rendered on the server from `getTodayContests`, which
 * already left out every contest the person may not see (a rep sees only
 * contests they are in; admins every one). Nothing at all when there is none.
 *
 * A running contest: its name, what it counts, its dates (US Eastern), the
 * day it is on, the leader's margin and the standings (rank, name, count so
 * far), the person's own line marked. A contest that ended in the last 7
 * days: "Contest over: <winner> won <name>", with the final standings
 * folded away.
 */
export function ContestPanel({ view }: { view: ContestTodayView }) {
  if (view.running.length === 0 && view.over.length === 0) return null;
  return (
    <section aria-labelledby="contests-title" className="mt-4 rounded-panel bg-sheet px-4 py-3 sm:px-5" data-contests>
      <h2 id="contests-title" className="text-base font-bold">
        {view.running.length === 1 && view.over.length === 0 ? "Contest" : "Contests"}
      </h2>
      {view.over.length ? (
        <ul className="mt-2 space-y-2">
          {view.over.map((contest) => (
            <li key={contest.id} className="rounded-chip bg-slip-wash px-3 py-2" data-contest-over={contest.id}>
              <p className="font-semibold break-words">{contest.text}</p>
              <p className="text-sm text-copy">
                {GOAL_METRIC_INFO[contest.metric].countLabel}, {contestSpan(contest.startsOn, contest.endsOn)} (US Eastern)
              </p>
              <details className="mt-1 text-sm">
                <summary className="min-h-9 cursor-pointer py-1 font-semibold underline-offset-2 hover:underline">Final standings</summary>
                <Standings metric={contest.metric} standings={contest.standings} viewerId={view.viewerId} />
              </details>
            </li>
          ))}
        </ul>
      ) : null}
      <div className={`grid gap-4 ${view.running.length > 1 ? "md:grid-cols-2" : ""}`}>
        {view.running.map((contest) => (
          <div key={contest.id} className="mt-2 min-w-0" data-contest={contest.id}>
            <p className="font-semibold break-words">{contest.name}</p>
            <p className="text-sm text-copy">
              {GOAL_METRIC_INFO[contest.metric].countLabel}, {contestSpan(contest.startsOn, contest.endsOn)} (US Eastern) · {contest.day}
            </p>
            {contest.unavailable ? (
              <p className="mt-1 text-sm text-copy">{contest.unavailable}. Nothing is counted for it yet.</p>
            ) : (
              <p className="mt-1 text-[0.9375rem] font-semibold" data-contest-margin>
                {contest.margin}
              </p>
            )}
            <Standings metric={contest.metric} standings={contest.standings} viewerId={view.viewerId} />
          </div>
        ))}
      </div>
    </section>
  );
}

function Standings({ metric, standings, viewerId }: { metric: GoalMetric; standings: ContestStanding[]; viewerId: string }) {
  if (standings.length === 0) return <p className="mt-1 text-sm text-copy">No participants left.</p>;
  return (
    <ol aria-label="Standings" className="mt-1 divide-y divide-ruling">
      {standings.map((s) => {
        const you = s.userId === viewerId;
        return (
          <li
            key={s.userId}
            className={`grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-x-3 py-1.5 text-[0.9375rem] ${you ? "font-semibold" : ""}`}
            data-contest-standing={s.userId}
            data-rank={s.rank}
          >
            <span className="text-sm text-copy tabular-nums">{ordinal(s.rank)}</span>
            <span className="truncate" title={s.name}>
              {s.name}
              {you ? <span className="text-copy"> (you)</span> : null}
            </span>
            <span className="text-right tabular-nums" data-count={s.count}>
              {formatGoalNumber(metric, s.count)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
