import Link from "next/link";
import {
  formatGoalNumber,
  GOAL_METRIC_INFO,
  GOAL_METRICS,
  LEADERBOARD_PERIOD_LABEL,
  LEADERBOARD_PERIODS,
  ordinal,
  type GoalMetric,
  type LeaderboardPeriod,
  type LeaderboardView as Board,
} from "@/lib/goals";
import { scorecardHref } from "@/lib/scorecard";
import { addDays, formatShortDate } from "@/lib/time";

/**
 * The leaderboard's body (unit 4.5a; reporting.md 13), rendered on the
 * server. The period and metric pickers are links (the choice lives in the
 * URL). Admins: a ranked list of every active rep with names; a rep: their
 * own rank ("3rd of 7"), their number and the team average, nothing about
 * anyone else.
 *
 * Unit 4.5b (reporting.md 15): each name opens that rep's scorecard (a rep:
 * "Your scorecard"); a rep on a ramp for this metric shows "Ramp goal (week
 * 2 of 6)" under their name. The board still ranks raw counts.
 */
export function LeaderboardView({ board }: { board: Board }) {
  const info = GOAL_METRIC_INFO[board.metric];
  const lastDay = addDays(board.range.to, -1);
  const span = board.range.from === lastDay ? formatShortDate(board.range.from) : `${formatShortDate(board.range.from)} – ${formatShortDate(lastDay)}`;
  return (
    <div className="mt-5" data-leaderboard={board.kind}>
      <Picker board={board} />
      <p className="mt-3 text-sm text-copy">
        {info.countLabel}, {LEADERBOARD_PERIOD_LABEL[board.period].toLowerCase()} ({span}, US Eastern).
        {board.metric === board.defaultMetric ? "" : ` The default is ${GOAL_METRIC_INFO[board.defaultMetric].countLabel.toLowerCase()}.`}
      </p>
      {board.unavailable ? (
        <p className="mt-4 rounded-panel bg-sheet px-4 py-3 text-[0.9375rem]" data-leaderboard-unavailable>
          <span className="font-semibold">{info.countLabel}:</span> {board.unavailable}. Nothing is counted for it yet.
        </p>
      ) : board.kind === "admin" ? (
        <AdminBoard board={board} />
      ) : (
        <RepBoard board={board} />
      )}
    </div>
  );
}

function hrefFor(period: LeaderboardPeriod, metric: GoalMetric): string {
  return `/leaderboard?period=${period}&metric=${metric}`;
}

function Picker({ board }: { board: Board }) {
  const chip = (current: boolean) =>
    `inline-flex min-h-10 items-center rounded-chip px-3 text-sm font-semibold ${current ? "bg-carbon text-sheet" : "hover:bg-wash"}`;
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
      <nav aria-label="Period" className="flex w-fit flex-wrap gap-1 rounded-chip border border-ruling p-0.5" data-leaderboard-period={board.period}>
        {LEADERBOARD_PERIODS.map((period) => (
          <Link
            key={period}
            href={hrefFor(period, board.metric)}
            scroll={false}
            aria-current={period === board.period ? "page" : undefined}
            className={chip(period === board.period)}
          >
            {LEADERBOARD_PERIOD_LABEL[period]}
          </Link>
        ))}
      </nav>
      <nav aria-label="Goal" className="flex w-fit flex-wrap gap-1 rounded-chip border border-ruling p-0.5" data-leaderboard-metric={board.metric}>
        {GOAL_METRICS.map((metric) => (
          <Link
            key={metric}
            href={hrefFor(board.period, metric)}
            scroll={false}
            aria-current={metric === board.metric ? "page" : undefined}
            className={chip(metric === board.metric)}
          >
            {GOAL_METRIC_INFO[metric].countLabel}
          </Link>
        ))}
      </nav>
    </div>
  );
}

function average(board: Board): string {
  const info = GOAL_METRIC_INFO[board.metric];
  const value = info.money ? formatGoalNumber(board.metric, board.average) : board.average.toLocaleString("en-US", { maximumFractionDigits: 1 });
  return value;
}

function AdminBoard({ board }: { board: Extract<Board, { kind: "admin" }> }) {
  if (board.entries.length === 0) {
    return <p className="mt-4 rounded-panel bg-sheet px-4 py-3 text-[0.9375rem] text-copy">No active reps yet. Approve reps on Settings → Users.</p>;
  }
  const top = Math.max(...board.entries.map((e) => e.count), 1);
  return (
    <section aria-label="Ranking" className="mt-4 rounded-panel bg-sheet px-4 py-3 sm:px-5">
      <ol className="divide-y divide-ruling">
        {board.entries.map((entry) => (
          <li
            key={entry.id}
            className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5"
            data-leaderboard-entry={entry.id}
            data-rank={entry.rank}
          >
            <span className="text-sm font-bold text-copy tabular-nums">{ordinal(entry.rank)}</span>
            <span className="min-w-0">
              <Link
                href={scorecardHref(entry.id)}
                className="block truncate font-semibold underline-offset-2 hover:underline"
                title={`${entry.name}'s scorecard`}
                data-scorecard-link
              >
                {entry.name}
              </Link>
              {entry.ramp ? (
                <span className="block text-xs text-copy" data-leaderboard-ramp={entry.ramp.week}>
                  {entry.ramp.text}
                </span>
              ) : null}
              <span className="mt-1 block h-1.5 overflow-hidden rounded-chip bg-wash" aria-hidden="true">
                <span className="block h-full bg-focus" style={{ width: `${(entry.count / top) * 100}%` }} />
              </span>
            </span>
            {entry.href ? (
              <Link href={entry.href} className="text-right text-lg font-bold tabular-nums underline-offset-2 hover:underline" data-count={entry.count}>
                {formatGoalNumber(board.metric, entry.count)}
              </Link>
            ) : (
              <span className="text-right text-lg font-bold tabular-nums" data-count={entry.count}>
                {formatGoalNumber(board.metric, entry.count)}
              </span>
            )}
          </li>
        ))}
      </ol>
      <p className="mt-2 border-t border-ruling pt-2 text-sm text-copy" data-leaderboard-average={board.average}>
        Team total <span className="font-semibold text-carbon">{formatGoalNumber(board.metric, board.total)}</span> · average{" "}
        <span className="font-semibold text-carbon">{average(board)}</span> per rep ({board.size} active {board.size === 1 ? "rep" : "reps"})
      </p>
    </section>
  );
}

function RepBoard({ board }: { board: Extract<Board, { kind: "rep" }> }) {
  const info = GOAL_METRIC_INFO[board.metric];
  if (!board.me) {
    return <p className="mt-4 rounded-panel bg-sheet px-4 py-3 text-[0.9375rem] text-copy">Only active reps are ranked.</p>;
  }
  const mine = formatGoalNumber(board.metric, board.me.count);
  return (
    <section aria-label="Your rank" className="mt-4 grid gap-3 sm:grid-cols-3">
      <div className="rounded-panel bg-sheet px-4 py-3">
        <p className="text-sm text-copy">Your rank</p>
        <p className="text-2xl font-bold tabular-nums" data-leaderboard-rank={board.me.rank} data-leaderboard-size={board.size}>
          {ordinal(board.me.rank)} of {board.size}
        </p>
        <Link href={scorecardHref(board.me.id)} className="text-sm font-semibold underline underline-offset-2" data-scorecard-link>
          Your scorecard
        </Link>
      </div>
      <div className="rounded-panel bg-sheet px-4 py-3">
        <p className="text-sm text-copy">Your {info.countLabel.toLowerCase()}</p>
        <p className="text-2xl font-bold tabular-nums" data-leaderboard-mine={board.me.count}>
          {board.me.href ? (
            <Link href={board.me.href} className="underline-offset-2 hover:underline">
              {mine}
            </Link>
          ) : (
            mine
          )}
        </p>
        {board.me.ramp ? (
          <p className="text-xs text-copy" data-leaderboard-ramp={board.me.ramp.week}>
            Your goal: {board.me.ramp.text}
          </p>
        ) : null}
      </div>
      <div className="rounded-panel bg-sheet px-4 py-3">
        <p className="text-sm text-copy">Team average</p>
        <p className="text-2xl font-bold tabular-nums" data-leaderboard-average={board.average}>
          {average(board)}
        </p>
      </div>
    </section>
  );
}
