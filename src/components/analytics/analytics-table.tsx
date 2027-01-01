import Link from "next/link";
import {
  formatMetric,
  METRIC_GROUPS,
  METRICS,
  metricValue,
  periodSearch,
  trendValues,
  isUncountedMetric,
  type AnalyticsRow,
  type MetricKey,
  type SalesAnalytics,
} from "@/lib/analytics";
import { TrendBars } from "./trend-bars";

/**
 * The Sales Analytics table (done rules reporting.md 4, 7, 8). Admins: one
 * row per person and Team total; reps: their own row and Team average. The
 * columns come in four groups, each with a short note of what counts. The
 * table scrolls sideways inside its own box with the person column fixed, so
 * the page itself never scrolls sideways on a phone (all-features.md rule 3);
 * `relative` makes the box the containing block of the trend's screen-reader
 * text (absolutely positioned), so it is clipped with the table instead of
 * widening the page. The 8-week trend sits under the numbers of the team row and the viewer's
 * own row from `md` up, and on the person's detail page at every size.
 */
export function AnalyticsTable({ data }: { data: SalesAnalytics }) {
  const search = periodSearch(data.period);
  const metrics = METRIC_GROUPS.flatMap((g) => g.metrics);
  return (
    <div
      role="region"
      aria-label="Sales numbers by person"
      tabIndex={0}
      className="relative mt-4 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      data-analytics-table
      data-tour="analytics-table"
    >
      <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
        <caption className="sr-only">
          {data.viewerRole === "admin" ? "Each person's numbers and the team total" : "Your numbers and the team average"}, {data.period.label}, US Eastern
          days
        </caption>
        <thead>
          <tr className="text-left align-bottom">
            <th
              scope="col"
              rowSpan={2}
              className="sticky left-0 z-10 w-32 max-w-[9rem] border-r border-b border-ruling bg-sheet px-3 py-2 font-semibold sm:w-44 sm:max-w-none"
            >
              Person
            </th>
            {METRIC_GROUPS.map((group) => (
              <th
                key={group.id}
                scope="colgroup"
                colSpan={group.metrics.length}
                className="border-b border-l border-ruling px-3 pt-2 pb-1 font-semibold"
              >
                {group.label}
                <span className="block text-xs font-normal text-copy">{group.note}</span>
              </th>
            ))}
          </tr>
          <tr className="text-right align-bottom text-sm text-copy">
            {METRIC_GROUPS.map((group) =>
              group.metrics.map((key, i) => (
                <th
                  key={key}
                  scope="col"
                  className={`max-w-[7.5rem] border-b border-ruling px-3 py-2 font-normal ${i === 0 ? "border-l" : ""}`}
                >
                  {METRICS[key].label}
                </th>
              )),
            )}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <Row key={row.person?.id ?? row.kind} row={row} data={data} search={search} metrics={metrics} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({ row, data, search, metrics }: { row: AnalyticsRow; data: SalesAnalytics; search: string; metrics: readonly MetricKey[] }) {
  const team = row.kind !== "person";
  const people = row.kind === "team_average" ? row.people : 1;
  const groupStarts = new Set(METRIC_GROUPS.map((g) => g.metrics[0]));
  const cellBase = `px-3 py-2 text-right align-top tabular-nums ${team ? "border-t-2 border-ruling bg-pad font-semibold" : "border-t border-ruling"}`;
  return (
    <tr data-row={row.kind} data-person={row.person?.id}>
      <th
        scope="row"
        className={`sticky left-0 z-10 w-32 max-w-[9rem] border-r border-ruling px-3 py-2 text-left align-top sm:w-44 sm:max-w-none ${
          team ? "border-t-2 bg-pad font-semibold" : "border-t bg-sheet font-semibold"
        }`}
      >
        {row.person ? (
          <Link href={`/sales-analytics/${row.person.id}?${search}`} className="break-words underline-offset-2 hover:underline">
            {row.person.name}
            {row.person.id === data.viewerId && data.viewerRole === "admin" ? <span className="font-normal text-copy"> (you)</span> : null}
          </Link>
        ) : row.kind === "team_total" ? (
          "Team total"
        ) : (
          <>
            Team average
            <span className="block text-xs font-normal text-copy">
              of {row.people} {row.people === 1 ? "person" : "people"}
            </span>
          </>
        )}
        {row.person && row.person.role === "admin" ? <span className="block text-xs font-normal text-copy">Admin</span> : null}
      </th>
      {metrics.map((key) => {
        const value = metricValue(key, row.counts, people);
        return (
          <td key={key} className={`${cellBase} ${groupStarts.has(key) ? "border-l border-l-ruling" : ""}`} data-metric={key}>
            <span className={value === null ? "text-copy" : ""}>{formatMetric(key, value)}</span>
            {row.trend && !isUncountedMetric(key) ? (
              <TrendBars metric={key} values={trendValues(key, row.trend, people)} weeks={data.weeks} className="mt-1 hidden items-end md:flex" />
            ) : null}
          </td>
        );
      })}
    </tr>
  );
}
