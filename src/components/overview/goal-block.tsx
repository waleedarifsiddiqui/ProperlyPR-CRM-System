import Link from "next/link";
import { PacePanel } from "@/components/goals/pace-panel";
import { formatGoalNumber, GOAL_METRIC_INFO, LEADERBOARD_PERIOD_LABEL, ordinal } from "@/lib/goals";
import { formatAverage, type OverviewGoal, type OverviewLeaderboard, type RepTeamGoalLine } from "@/lib/overview";

/**
 * The team goal and this week's leaderboard (done rule reporting.md 5d).
 * Admins: 4.5a's team goal block as Today shows it (`PacePanel`), and the top
 * three of this week's leaderboard on the admins' default metric, with names
 * and numbers. A rep: each team goal's progress with their own count and the
 * average (no names), and their own rank with the team average (rule 13's
 * pattern: no other name leaves the server).
 */
export function GoalBlock({ goal, leaderboard }: { goal: OverviewGoal; leaderboard: OverviewLeaderboard }) {
  return (
    <section aria-labelledby="goal-title" className="min-w-0 rounded-panel border border-ruling bg-sheet p-4" data-overview-block="goal" data-tour="overview-goal">
      <h2 id="goal-title" className="text-lg font-bold">
        Team goal and leaderboard
      </h2>
      {goal.kind === "admin" ? (
        <PacePanel view={goal.pace} />
      ) : (
        <RepGoals lines={goal.lines} />
      )}
      <Leaderboard leaderboard={leaderboard} />
    </section>
  );
}

function RepGoals({ lines }: { lines: RepTeamGoalLine[] }) {
  return (
    <ul className="mt-2 divide-y divide-ruling" aria-label="Team goals">
      {lines.map((line) => {
        const info = GOAL_METRIC_INFO[line.metric];
        const noun = info.money ? "" : ` ${(line.target ?? line.total) === 1 ? info.one : info.many}`;
        return (
          <li key={line.metric} className="py-2 text-[0.9375rem]" data-team-goal={line.metric}>
            <p>
              <span className="font-semibold">{line.label}</span>
              {": "}
              <span className="tabular-nums" data-team-total={line.total}>
                {line.target !== null
                  ? `team ${formatGoalNumber(line.metric, line.total)} of ${formatGoalNumber(line.metric, line.target)}${noun} ${line.when}`
                  : `team ${formatGoalNumber(line.metric, line.total)}${noun} ${line.when}, no team goal set`}
              </span>
              {line.target !== null && line.total >= line.target ? <span className="text-copy"> · Goal met</span> : null}
            </p>
            {line.target !== null ? (
              <div className="mt-1 h-2 overflow-hidden rounded-chip bg-wash" aria-hidden="true">
                <div className="h-full bg-focus" style={{ width: `${Math.min(100, (line.total / Math.max(line.target, 1)) * 100)}%` }} />
              </div>
            ) : null}
            <p className="mt-1 text-sm text-copy">
              You:{" "}
              {line.mineHref ? (
                <Link href={line.mineHref} className="font-semibold text-carbon tabular-nums underline-offset-2 hover:underline" data-my-count={line.mine}>
                  {formatGoalNumber(line.metric, line.mine)}
                </Link>
              ) : (
                <span className="font-semibold text-carbon tabular-nums">{formatGoalNumber(line.metric, line.mine)}</span>
              )}{" "}
              · team average {info.money ? formatGoalNumber(line.metric, Math.round(line.average)) : formatAverage(line.average)}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function Leaderboard({ leaderboard }: { leaderboard: OverviewLeaderboard }) {
  const board = leaderboard.board;
  const info = GOAL_METRIC_INFO[board.metric];
  const href = `/leaderboard?period=week&metric=${board.metric}`;
  const average = info.money ? formatGoalNumber(board.metric, Math.round(board.average)) : formatAverage(board.average);
  return (
    <div className="mt-4 border-t border-ruling pt-3" data-overview-leaderboard={leaderboard.kind}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-bold">
          {LEADERBOARD_PERIOD_LABEL.week}: {info.countLabel.toLowerCase()}
        </h3>
        <Link href={href} className="text-sm font-semibold underline-offset-2 hover:underline">
          Full leaderboard
        </Link>
      </div>
      {leaderboard.kind === "admin" ? (
        leaderboard.top.length === 0 ? (
          <p className="mt-1 text-sm text-copy">No active reps yet.</p>
        ) : (
          <ol className="mt-2 space-y-1" aria-label="Top three this week">
            {leaderboard.top.map((entry) => (
              <li key={entry.id} className="flex items-baseline justify-between gap-3 text-[0.9375rem]" data-leaderboard-rank={entry.rank}>
                <span className="min-w-0 break-words">
                  <span className="mr-2 font-semibold tabular-nums">{ordinal(entry.rank)}</span>
                  {entry.name}
                </span>
                {entry.href ? (
                  <Link href={entry.href} className="shrink-0 font-semibold tabular-nums underline-offset-2 hover:underline" data-leaderboard-count={entry.count}>
                    {formatGoalNumber(board.metric, entry.count)}
                  </Link>
                ) : (
                  <span className="shrink-0 font-semibold tabular-nums">{formatGoalNumber(board.metric, entry.count)}</span>
                )}
              </li>
            ))}
          </ol>
        )
      ) : leaderboard.board.me ? (
        <p className="mt-2 text-[0.9375rem]" data-leaderboard-rank={leaderboard.board.me.rank}>
          You are <span className="font-semibold">{ordinal(leaderboard.board.me.rank)}</span> of {board.size} with{" "}
          {leaderboard.board.me.href ? (
            <Link href={leaderboard.board.me.href} className="font-semibold tabular-nums underline-offset-2 hover:underline" data-leaderboard-count={leaderboard.board.me.count}>
              {formatGoalNumber(board.metric, leaderboard.board.me.count)}
            </Link>
          ) : (
            <span className="font-semibold tabular-nums">{formatGoalNumber(board.metric, leaderboard.board.me.count)}</span>
          )}
          . Team average {average}.
        </p>
      ) : (
        <p className="mt-2 text-sm text-copy">You aren&apos;t on the leaderboard (it ranks active reps). Team average {average}.</p>
      )}
      <p className="mt-2 text-xs text-copy">This week runs Monday to Sunday, US Eastern. The metric is the one admins chose on Settings.</p>
    </div>
  );
}
