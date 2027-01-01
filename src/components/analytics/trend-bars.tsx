import { formatMetric, METRICS, type MetricKey, type TrendWeek } from "@/lib/analytics";

/**
 * The 8-week trend of one metric (done rule reporting.md 8): eight small bars,
 * oldest on the left, the current week (to date) darkest. Heights are relative
 * to the largest of the eight; a week with nothing to show ("—") is an empty
 * outline. Screen readers get the weeks and values as a list instead.
 * `labelled` adds the first and last week under the bars (the detail page).
 */
export function TrendBars({
  metric,
  values,
  weeks,
  labelled = false,
  className = "",
}: {
  metric: MetricKey;
  values: readonly (number | null)[];
  weeks: readonly TrendWeek[];
  labelled?: boolean;
  className?: string;
}) {
  const max = Math.max(0, ...values.map((v) => (v === null || !Number.isFinite(v) ? 0 : v)));
  const label = METRICS[metric].label;
  return (
    <span className={`flex-col gap-1 ${className || "flex"}`} data-trend={metric}>
      <span aria-hidden="true" className="flex h-6 items-end gap-0.5">
        {values.map((value, i) => {
          const week = weeks[i];
          const empty = value === null || !Number.isFinite(value);
          const height = empty || max === 0 ? 0 : Math.max(8, Math.round((value / max) * 100));
          return (
            <span
              key={week?.from ?? i}
              title={`Week of ${week?.label ?? ""}: ${formatMetric(metric, value)}`}
              className={[
                "block w-1.5 rounded-[2px]",
                empty ? "h-full border border-dashed border-ruling" : week?.current ? "bg-carbon" : "bg-copy/60",
                !empty && height === 0 ? "h-px" : "",
              ].join(" ")}
              style={empty || height === 0 ? undefined : { height: `${height}%` }}
            />
          );
        })}
      </span>
      {labelled && weeks.length ? (
        <span aria-hidden="true" className="flex justify-between gap-2 text-xs text-copy">
          <span>{weeks[0].label}</span>
          <span>This week</span>
        </span>
      ) : null}
      <span className="sr-only">
        {label}, last {values.length} weeks:{" "}
        {values.map((value, i) => `week of ${weeks[i]?.label ?? i + 1}${weeks[i]?.current ? " (this week so far)" : ""}: ${formatMetric(metric, value)}`).join("; ")}
      </span>
    </span>
  );
}
