import Link from "next/link";
import {
  formatMetric,
  isUncountedMetric,
  METRIC_GROUPS,
  METRICS,
  metricValue,
  trendValues,
  type MetricKey,
  type PersonAnalytics,
} from "@/lib/analytics";
import { TrendBars } from "./trend-bars";

/**
 * One person's Sales Analytics (`/sales-analytics/[userId]`): every metric
 * for the period next to the team average, the 8-week trend of each at every
 * screen size (the table hides it below `md`), and the top dispositions on
 * the person's calls. Numbers link to the list behind them where the CRM has
 * one (the person's calls in the period on Calls); reading only.
 */
export function PersonDetail({ data }: { data: PersonAnalytics }) {
  const { person, period } = data;
  const own = data.viewerRole !== "admin";
  const callsHref = `/calls?${new URLSearchParams({ rep: person.id, from: period.from, to: period.to }).toString()}`;
  const linkFor = (key: MetricKey): string | null => {
    // Unit 4.6: the scored calls are among these (each call's coaching notes are on its lead's Calls panel).
    if (key === "callsMade" || key === "connected" || key === "talkTime" || key === "callsScored") return callsHref;
    return null;
  };
  const statusLink = (status: "interested" | "meeting_booked") =>
    `/organizations?${new URLSearchParams({ status, rep: person.id }).toString()}`;
  const meetingsHref = data.viewerRole === "admin" ? `/meetings?${new URLSearchParams({ organizer: person.id }).toString()}` : "/meetings";

  return (
    <div className="mt-6 space-y-6">
      {METRIC_GROUPS.map((group) => (
        <section key={group.id} aria-labelledby={`group-${group.id}`} className="rounded-panel border border-ruling bg-sheet p-4">
          <h2 id={`group-${group.id}`} className="text-lg font-bold">
            {group.label}
          </h2>
          <p className="text-sm text-copy">{group.note}</p>
          <div className="mt-2 hidden grid-cols-[minmax(0,1fr)_7rem_7rem_11rem] gap-3 text-sm text-copy sm:grid">
            <span>Metric</span>
            <span className="text-right">{own ? "You" : person.name}</span>
            <span className="text-right">Team average</span>
            <span>Last 8 weeks</span>
          </div>
          <ul className="divide-y divide-ruling">
            {group.metrics.map((key) => {
              const value = metricValue(key, data.row.counts);
              const average = metricValue(key, data.teamAverage.counts, data.teamAverage.people);
              const href = value !== null ? linkFor(key) : null;
              return (
                <li key={key} className="grid gap-x-3 gap-y-1 py-3 sm:grid-cols-[minmax(0,1fr)_7rem_7rem_11rem] sm:items-start" data-metric={key}>
                  <div className="min-w-0">
                    <p className="font-semibold">{METRICS[key].label}</p>
                    <p className="text-sm text-copy">{METRICS[key].note}</p>
                    {key === "interested" || key === "meetingsBooked" ? (
                      <p className="mt-1 text-sm">
                        <Link
                          href={statusLink(key === "interested" ? "interested" : "meeting_booked")}
                          className="font-semibold underline underline-offset-2"
                        >
                          {own ? "Your" : `${person.name}'s`} leads at {key === "interested" ? "Interested" : "Meeting booked"} now
                        </Link>
                        {key === "meetingsBooked" ? (
                          <>
                            {" · "}
                            <Link href={meetingsHref} className="font-semibold underline underline-offset-2">
                              Open Meetings
                            </Link>
                          </>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                  <p className="flex items-baseline justify-between gap-2 sm:block sm:text-right">
                    <span className="text-sm text-copy sm:hidden">{own ? "You" : person.name}</span>
                    {href ? (
                      <Link
                        href={href}
                        className="text-xl font-bold tabular-nums underline underline-offset-2"
                        title="All calls in the period on Calls, made and taken"
                        aria-label={`${METRICS[key].label}: ${formatMetric(key, value)}. Open all ${own ? "your" : `${person.name}'s`} calls in the period on Calls, made and taken`}
                      >
                        {formatMetric(key, value)}
                      </Link>
                    ) : (
                      <span className={`text-xl font-bold tabular-nums ${value === null ? "text-copy" : ""}`}>{formatMetric(key, value)}</span>
                    )}
                  </p>
                  <p className="flex items-baseline justify-between gap-2 sm:block sm:text-right">
                    <span className="text-sm text-copy sm:hidden">Team average</span>
                    <span className="tabular-nums">{formatMetric(key, average)}</span>
                  </p>
                  <div className="flex items-center justify-between gap-2 sm:block">
                    <span className="text-sm text-copy sm:hidden">Last 8 weeks</span>
                    {data.row.trend && !isUncountedMetric(key) ? (
                      <TrendBars metric={key} values={trendValues(key, data.row.trend)} weeks={data.weeks} labelled className="flex w-28" />
                    ) : (
                      <span className="text-sm text-copy">—</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}

      <section aria-labelledby="dispositions" className="rounded-panel border border-ruling bg-sheet p-4">
        <h2 id="dispositions" className="text-lg font-bold">
          Dispositions
        </h2>
        <p className="text-sm text-copy">
          The dispositions set in JustCall on {own ? "your" : `${person.name}'s`} calls in the period (made or taken), most used first.
        </p>
        {data.dispositions.length ? (
          <ul className="mt-2 divide-y divide-ruling">
            {data.dispositions.map((d) => (
              <li key={d.disposition ?? "(none)"} className="flex items-baseline justify-between gap-3 py-2">
                <span className={`min-w-0 break-words ${d.disposition ? "" : "text-copy"}`}>{d.disposition ?? "No disposition"}</span>
                <span className="font-semibold tabular-nums">{d.calls.toLocaleString("en-US")}</span>
              </li>
            ))}
            {data.otherDispositionCalls > 0 ? (
              <li className="flex items-baseline justify-between gap-3 py-2 text-copy">
                <span>Other dispositions</span>
                <span className="font-semibold tabular-nums">{data.otherDispositionCalls.toLocaleString("en-US")}</span>
              </li>
            ) : null}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-copy">No calls in this period.</p>
        )}
        {data.dispositions.length ? (
          <p className="mt-2 text-sm">
            <Link href={callsHref} className="font-semibold underline underline-offset-2">
              Open these calls on Calls
            </Link>
          </p>
        ) : null}
      </section>
    </div>
  );
}
