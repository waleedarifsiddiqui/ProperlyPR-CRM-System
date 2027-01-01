import Link from "next/link";
import {
  ACTIVITY_DEFINITIONS,
  ACTIVITY_LABELS,
  ACTIVITY_METRICS,
  ACTIVITY_WINDOWS,
  AVERAGE_DAYS,
  formatAverage,
  WINDOW_LABELS,
  type ActivityCell,
  type ActivityMetric,
  type ActivityRow,
  type ActivityWindow,
  type OverviewActivity,
  type WindowNumbers,
} from "@/lib/overview";
import { formatShortDate } from "@/lib/time";

/** The number shown for a window: the count, or the 7 days' average. */
function shown(numbers: WindowNumbers, w: ActivityWindow): string {
  return w === "week" ? formatAverage(numbers.week / AVERAGE_DAYS) : numbers[w].toLocaleString("en-US");
}

function ariaFor(metric: ActivityMetric, numbers: WindowNumbers, w: ActivityWindow, who: string): string {
  const label = ACTIVITY_LABELS[metric];
  if (w === "week") {
    return `${label}, ${who}, 7-day average: ${formatAverage(numbers.week / AVERAGE_DAYS)} (${numbers.week} in the 7 days before today). Open the list.`;
  }
  return `${label}, ${who}, ${w}: ${numbers[w]}. Open the list.`;
}

/** One number, linking to the list behind it (rule 6). */
function ActivityNumber({ cell, metric, w, who, big = false }: { cell: ActivityCell; metric: ActivityMetric; w: ActivityWindow; who: string; big?: boolean }) {
  if (!cell.numbers) {
    return (
      <span className="text-copy" title="Texts come with the SMS unit." data-activity-number="none">
        —
      </span>
    );
  }
  const href = cell.hrefs[w];
  const text = shown(cell.numbers, w);
  const className = `tabular-nums ${big ? "text-xl font-semibold" : "font-semibold"}`;
  return href ? (
    <Link
      href={href}
      className={`${className} underline-offset-2 hover:underline`}
      aria-label={ariaFor(metric, cell.numbers, w, who)}
      data-activity-number={w === "week" ? cell.numbers.week : cell.numbers[w]}
    >
      {text}
    </Link>
  ) : (
    <span className={className}>{text}</span>
  );
}

/**
 * Today's activity (done rule reporting.md 5a): calls, connects, emails sent,
 * texts and meetings booked, each today, yesterday and the 7-day average
 * (the seven US Eastern days before today ÷ 7). An admin sees the team's
 * totals with a per-person breakdown under a disclosure; a rep sees their
 * own numbers with the team average beside each (no names, no links, rule 4).
 */
export function ActivityBlock({ activity }: { activity: OverviewActivity }) {
  const admin = activity.people !== null;
  const who = admin ? "team" : "you";
  const week = activity.windows.week;
  return (
    <section aria-labelledby="activity-title" className="min-w-0 rounded-panel border border-ruling bg-sheet p-4" data-overview-block="activity" data-tour="overview-activity">
      <h2 id="activity-title" className="text-lg font-bold">
        Today&apos;s activity
      </h2>
      <p className="mt-1 text-sm text-copy">
        {admin ? "The whole team's numbers." : "Your numbers, with the team average per person beside them."} The 7-day average covers{" "}
        {formatShortDate(week.from)} – {formatShortDate(week.to)}, US Eastern days.
      </p>
      <div className="mt-3 max-w-full overflow-x-auto">
        <table className="w-full min-w-[20rem] border-separate border-spacing-0 text-[0.9375rem]">
          <caption className="sr-only">{admin ? "The team's activity" : "Your activity"}: today, yesterday and the 7-day average</caption>
          <thead>
            <tr className="text-right text-sm text-copy">
              <th scope="col" className="border-b border-ruling py-2 pr-3 text-left font-normal">
                <span className="sr-only">Activity</span>
              </th>
              {ACTIVITY_WINDOWS.map((w) => (
                <th key={w} scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                  {WINDOW_LABELS[w]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ACTIVITY_METRICS.map((metric) => {
              const cell = activity.main.cells[metric];
              const average = activity.teamAverage?.[metric] ?? null;
              return (
                <tr key={metric} data-activity={metric}>
                  <th scope="row" className="border-t border-ruling py-2 pr-3 text-left align-top font-normal">
                    {ACTIVITY_LABELS[metric]}
                    {metric === "texts" ? <span className="block text-xs text-copy">Texts come with the SMS unit.</span> : null}
                  </th>
                  {ACTIVITY_WINDOWS.map((w) => (
                    <td key={w} className="border-t border-ruling px-2 py-2 text-right align-top" data-window={w}>
                      <ActivityNumber cell={cell} metric={metric} w={w} who={who} big={w === "today"} />
                      {!admin && metric !== "texts" ? (
                        <span className="block text-xs text-copy tabular-nums" data-team-average={average ? (w === "week" ? average.week / AVERAGE_DAYS : average[w]) : 0}>
                          team avg {average ? formatAverage(w === "week" ? average.week / AVERAGE_DAYS : average[w]) : "0"}
                        </span>
                      ) : null}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {admin && activity.people ? <Breakdown people={activity.people} /> : null}
      <details className="mt-3 text-sm text-copy">
        <summary className="inline-flex min-h-10 cursor-pointer items-center font-semibold text-carbon">What each number counts</summary>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {ACTIVITY_METRICS.map((m) => (
            <li key={m}>
              <span className="font-semibold text-carbon">{ACTIVITY_LABELS[m]}:</span> {ACTIVITY_DEFINITIONS[m]}
            </li>
          ))}
          {!admin ? <li>The team average is the team&apos;s total divided by the number of people on the team.</li> : null}
        </ul>
      </details>
    </section>
  );
}

const BREAKDOWN_METRICS = ACTIVITY_METRICS.filter((m) => m !== "texts");

/** Admins: each person's numbers, in a box that scrolls sideways with the name fixed (all-features.md rule 3). */
function Breakdown({ people }: { people: ActivityRow[] }) {
  return (
    <details className="mt-3" data-activity-breakdown>
      <summary className="inline-flex min-h-10 cursor-pointer items-center text-sm font-semibold">By person ({people.length})</summary>
      <div
        role="region"
        aria-label="Activity by person"
        tabIndex={0}
        className="relative mt-2 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
          <caption className="sr-only">Each person&apos;s activity: today, yesterday and the 7-day average</caption>
          <thead>
            <tr className="text-left align-bottom">
              <th scope="col" rowSpan={2} className="sticky left-0 z-10 w-32 max-w-[9rem] border-r border-b border-ruling bg-sheet px-3 py-2 font-semibold sm:w-44 sm:max-w-none">
                Person
              </th>
              {BREAKDOWN_METRICS.map((m) => (
                <th key={m} scope="colgroup" colSpan={3} className="border-b border-l border-ruling px-3 pt-2 pb-1 font-semibold">
                  {ACTIVITY_LABELS[m]}
                </th>
              ))}
            </tr>
            <tr className="text-right text-sm text-copy">
              {BREAKDOWN_METRICS.map((m) =>
                ACTIVITY_WINDOWS.map((w, i) => (
                  <th key={`${m}-${w}`} scope="col" className={`border-b border-ruling px-3 py-2 font-normal ${i === 0 ? "border-l" : ""}`}>
                    {w === "week" ? "7-day avg" : WINDOW_LABELS[w]}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {people.map((row) => (
              <tr key={row.person!.id} data-person={row.person!.id}>
                <th scope="row" className="sticky left-0 z-10 w-32 max-w-[9rem] border-t border-r border-ruling bg-sheet px-3 py-2 text-left align-top font-semibold break-words sm:w-44 sm:max-w-none">
                  {row.person!.name}
                  {row.person!.role === "admin" ? <span className="block text-xs font-normal text-copy">Admin</span> : null}
                </th>
                {BREAKDOWN_METRICS.map((m) =>
                  ACTIVITY_WINDOWS.map((w, i) => (
                    <td key={`${m}-${w}`} className={`border-t border-ruling px-3 py-2 text-right align-top ${i === 0 ? "border-l" : ""}`}>
                      <ActivityNumber cell={row.cells[m]} metric={m} w={w} who={row.person!.name} />
                    </td>
                  )),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
