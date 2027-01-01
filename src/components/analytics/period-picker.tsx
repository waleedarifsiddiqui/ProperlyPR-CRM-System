import Form from "next/form";
import Link from "next/link";
import { PERIOD_LABELS, periodSearch, type AnalyticsPeriod } from "@/lib/analytics";

/**
 * The period picker (done rule reporting.md 7): Today, This week, This month
 * and a custom range of two dates, all US Eastern days. The period lives in
 * the URL (`?period=…&from=&to=`), so a view can be linked and refreshed.
 * `basePath` is the page the choices go to (the table or one person's detail).
 */
export function PeriodPicker({ period, basePath }: { period: AnalyticsPeriod; basePath: string }) {
  const fixed = (["today", "week", "month"] as const).map((kind) => ({
    kind,
    href: `${basePath}?${periodSearch({ kind, from: period.from, to: period.to })}`,
  }));
  return (
    <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end" data-tour="period-picker">
      <nav aria-label="Period" className="flex flex-wrap gap-1.5">
        {fixed.map(({ kind, href }) => {
          const active = period.kind === kind;
          return (
            <Link
              key={kind}
              href={href}
              aria-current={active ? "page" : undefined}
              className={[
                "inline-flex min-h-10 items-center rounded-chip border px-3 text-sm font-semibold",
                active ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet text-carbon hover:bg-wash",
              ].join(" ")}
            >
              {PERIOD_LABELS[kind]}
            </Link>
          );
        })}
      </nav>
      <Form action={basePath} className="flex flex-wrap items-end gap-2" aria-label="Custom range">
        <input type="hidden" name="period" value="custom" />
        <label className="flex flex-col text-sm text-copy">
          From (ET)
          <input
            type="date"
            name="from"
            required
            defaultValue={period.from}
            className="mt-1 min-h-10 rounded-chip border border-ruling bg-sheet px-2 text-base text-carbon"
          />
        </label>
        <label className="flex flex-col text-sm text-copy">
          To (ET)
          <input
            type="date"
            name="to"
            required
            defaultValue={period.to}
            className="mt-1 min-h-10 rounded-chip border border-ruling bg-sheet px-2 text-base text-carbon"
          />
        </label>
        <button
          type="submit"
          aria-current={period.kind === "custom" ? "true" : undefined}
          className={[
            "min-h-10 rounded-chip border px-3 text-sm font-semibold",
            period.kind === "custom" ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet text-carbon hover:bg-wash",
          ].join(" ")}
        >
          Show custom range
        </button>
      </Form>
    </div>
  );
}
