import Link from "next/link";
import type { NeedsHelpFlag } from "@/lib/goal-ramps";
import { formatGoalNumber, GOAL_METRIC_INFO, type MyGoalLine, type PaceView, type Streak, type TeamGoalLine } from "@/lib/goals";
import { scorecardHref } from "@/lib/scorecard";

/**
 * Unit 4.5a (done rules docs/done/reporting.md 12 and 13): the goals block
 * at the top of Today, under the header. Rendered on the server
 * (src/app/(app)/today/page.tsx) and handed to `TodayView` as a slot.
 *
 * - A rep: "Your pace", one line per goal set for them ("17 more calls today
 *   to stay on track", "Goal met", "2 of 5 this month") with the count
 *   linking to the list behind it, and the daily call streak beside the call
 *   goal. No goal set: nothing at all, except one case: a rep whose call goal
 *   was removed today but who still has a streak from earlier working days
 *   sees "Calls per day: No goal today" with the streak, so it doesn't vanish
 *   without a word.
 * - An admin: "Team goals", each metric's team goal and the team's total,
 *   and each active rep's share as a compact bar list. No team goal: "No goal
 *   set" with a link to Settings.
 *
 * Every period is US Eastern (today, Monday-to-Sunday week, calendar month).
 *
 * Unit 4.5b (reporting.md 15): a ramp goal says "Ramp goal (week 2 of 6)"
 * beside it; the admin's block starts with the needs-help rows ("Ali is
 * behind on meetings booked this week: 2 of 10, 60% pace is 4"), which the
 * server sends to admins only; each rep's name opens their scorecard.
 */
export function PacePanel({ view }: { view: PaceView }) {
  if (view.kind === "rep") return <RepPace lines={view.lines} streak={view.streak} hasCallGoal={view.callGoal !== null} />;
  return <TeamGoals lines={view.lines} flags={view.flags} />;
}

function RepPace({ lines, streak, hasCallGoal }: { lines: MyGoalLine[]; streak: Streak | null; hasCallGoal: boolean }) {
  // Reps with no goal set see nothing (reporting.md 12: the "No goal set" line is for admins).
  if (lines.length === 0 && !(streak && streak.days > 0)) return null;
  return (
    <section aria-labelledby="pace-title" className="mt-4 rounded-panel bg-sheet px-4 py-3 sm:px-5" data-pace="rep">
      <h2 id="pace-title" className="text-base font-bold">
        Your pace
      </h2>
      <ul className="mt-1 divide-y divide-ruling">
        {lines.map((line) => (
          <li key={line.metric} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2" data-pace-metric={line.metric}>
            <span className="min-w-0 text-[0.9375rem]">
              <span className="text-copy">{line.label}: </span>
              {line.ramp ? (
                <span className="mr-1 inline-flex rounded-chip bg-wash px-2 py-0.5 align-middle text-xs font-semibold" data-ramp={line.ramp.week}>
                  {line.ramp.text}
                </span>
              ) : null}
              {line.pace ? (
                <span
                  className={`font-semibold ${line.pace.state === "behind" ? "text-carbon" : ""}`}
                  data-pace-state={line.pace.state}
                  data-pace-more={line.pace.more}
                >
                  {line.pace.text}
                </span>
              ) : (
                <span className="font-semibold text-copy" data-pace-state="unavailable">
                  {line.unavailable}
                </span>
              )}
              {line.metric === "calls_per_day" && streak ? <StreakChip streak={streak} /> : null}
            </span>
            {line.pace ? <Count text={line.pace.progress} href={line.href} /> : null}
          </li>
        ))}
        {!hasCallGoal && streak && streak.days > 0 ? (
          <li className="py-2 text-[0.9375rem]" data-pace-metric="streak-only">
            <span className="text-copy">Calls per day: </span>
            <span className="font-semibold">No goal today</span>
            <StreakChip streak={streak} />
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/** "5-day streak", with "at risk" until today's goal is hit (reporting.md 13). */
function StreakChip({ streak }: { streak: Streak }) {
  if (streak.days === 0) return null;
  const days = `${streak.days}${streak.capped ? "+" : ""}-day streak`;
  return (
    <span
      className={`ml-2 inline-flex items-center rounded-chip px-2 py-0.5 align-middle text-xs font-semibold ${
        streak.atRisk ? "bg-slip-wash text-carbon" : "bg-wash text-carbon"
      }`}
      data-streak={streak.days}
      data-streak-at-risk={streak.atRisk ? "true" : undefined}
      title="Working days in a row (Monday to Friday, US Eastern) on which you hit your calls-per-day goal."
    >
      {days}
      {streak.atRisk ? " · at risk: hit today's goal to keep it" : ""}
    </span>
  );
}

function Count({ text, href }: { text: string; href: string | null }) {
  const className = "shrink-0 text-sm text-copy tabular-nums";
  return href ? (
    <Link href={href} className={`${className} underline-offset-2 hover:underline`} data-pace-count>
      {text}
    </Link>
  ) : (
    <span className={className} data-pace-count>
      {text}
    </span>
  );
}

function TeamGoals({ lines, flags }: { lines: TeamGoalLine[]; flags: NeedsHelpFlag[] }) {
  const counted = lines.filter((l) => !l.unavailable);
  const waiting = lines.filter((l) => l.unavailable);
  return (
    <section aria-labelledby="team-goals-title" className="mt-4 rounded-panel bg-sheet px-4 py-3 sm:px-5" data-pace="admin">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="team-goals-title" className="text-base font-bold">
          Team goals
        </h2>
        <span className="flex gap-3 text-sm">
          <Link href="/leaderboard" className="font-semibold underline-offset-2 hover:underline">
            Leaderboard
          </Link>
          <Link href="/settings#goals" className="font-semibold underline-offset-2 hover:underline">
            Set goals
          </Link>
        </span>
      </div>
      {flags.length ? (
        <ul aria-label="Reps who need help" className="mt-2 space-y-1" data-needs-help>
          {flags.map((flag) => (
            <li key={`${flag.userId}:${flag.metric}`} className="rounded-chip bg-slip-wash px-3 py-1.5 text-[0.9375rem]" data-needs-help-rep={flag.userId}>
              <Link href={flag.href} className="font-semibold break-words underline-offset-2 hover:underline">
                {flag.text}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-2 grid gap-4 md:grid-cols-2">
        {counted.map((line) => (
          <TeamLine key={line.metric} line={line} />
        ))}
      </div>
      {waiting.length ? (
        <p className="mt-3 text-sm text-copy" data-team-goal-unavailable>
          {waiting.map((l, i) => (
            <span key={l.metric}>
              {i > 0 ? " · " : ""}
              {l.label}: {l.target !== null ? `goal ${formatGoalNumber(l.metric, l.target)}, ` : ""}
              {l.unavailable}
            </span>
          ))}
        </p>
      ) : null}
    </section>
  );
}

function TeamLine({ line }: { line: TeamGoalLine }) {
  const info = GOAL_METRIC_INFO[line.metric];
  // Bars: each rep's share of the team goal, or of the best count when there is no team goal.
  const scale = Math.max(line.target ?? 0, ...line.reps.map((r) => r.count), 1);
  // "4 of 60 calls today" with a team goal, "4 calls today" without one.
  const noun = info.money ? "" : ` ${(line.target ?? line.total) === 1 ? info.one : info.many}`;
  const total =
    line.target !== null
      ? `${formatGoalNumber(line.metric, line.total)} of ${formatGoalNumber(line.metric, line.target)}${noun} ${line.when}`
      : `${formatGoalNumber(line.metric, line.total)}${noun} ${line.when}`;
  return (
    <div className="min-w-0" data-team-goal={line.metric}>
      <p className="text-[0.9375rem]">
        <span className="font-semibold">{line.label}</span>
        {": "}
        {line.href ? (
          <Link href={line.href} className="tabular-nums underline-offset-2 hover:underline" data-team-total={line.total}>
            {total}
          </Link>
        ) : (
          <span className="tabular-nums" data-team-total={line.total}>
            {total}
          </span>
        )}
        {line.target !== null ? (
          <span className="text-copy" data-team-target={line.target}>
            {line.total >= line.target ? " · Goal met" : ""}
          </span>
        ) : (
          <span className="text-copy" data-team-target="none">
            {" "}
            · No goal set.{" "}
            <Link href="/settings#goals" className="font-semibold text-carbon underline underline-offset-2">
              Set one on Settings
            </Link>
          </span>
        )}
      </p>
      {line.target !== null ? (
        <div className="mt-1 h-2 overflow-hidden rounded-chip bg-wash" aria-hidden="true">
          <div className="h-full bg-focus" style={{ width: `${Math.min(100, (line.total / Math.max(line.target, 1)) * 100)}%` }} />
        </div>
      ) : null}
      {line.reps.length === 0 ? (
        <p className="mt-1 text-sm text-copy">No active reps yet.</p>
      ) : (
        <ul aria-label={`${line.label} by rep`} className="mt-2 space-y-1">
          {line.reps.map((rep) => (
            <li key={rep.id} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_4.5rem] items-center gap-2 text-sm" data-team-rep={rep.id}>
              <span className="min-w-0">
                <Link href={scorecardHref(rep.id)} className="block truncate underline-offset-2 hover:underline" title={`${rep.name}'s scorecard`}>
                  {rep.name}
                </Link>
                {rep.ramp ? (
                  <span className="block truncate text-xs text-copy" title={rep.ramp.text} data-team-rep-ramp={rep.ramp.week}>
                    {rep.ramp.text}
                  </span>
                ) : null}
              </span>
              <span className="h-2 overflow-hidden rounded-chip bg-wash" aria-hidden="true">
                <span className="block h-full bg-carbon" style={{ width: `${Math.min(100, (rep.count / scale) * 100)}%` }} />
              </span>
              {rep.href ? (
                <Link href={rep.href} className="text-right tabular-nums underline-offset-2 hover:underline" data-team-rep-count={rep.count}>
                  {formatGoalNumber(line.metric, rep.count)}
                  {rep.goal !== null ? <span className="text-copy"> / {formatGoalNumber(line.metric, rep.goal)}</span> : null}
                </Link>
              ) : (
                <span className="text-right tabular-nums" data-team-rep-count={rep.count}>
                  {formatGoalNumber(line.metric, rep.count)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
