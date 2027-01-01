import {
  periodSearch,
  SOURCE_CONVERSION_COLUMNS,
  SOURCE_CONVERSION_LABELS,
  SOURCE_CONVERSION_NOTES,
  type SalesAnalytics,
  type SourceConversionCounts,
} from "@/lib/analytics";
import { LEAD_SOURCE_LABELS } from "@/lib/lead-source";
import { SendToSheetButton } from "@/components/sheets/send-to-sheet";

/**
 * Conversion by source (unit 4.3b; done rule lead-source.md 3), the second
 * table on Sales Analytics: per lead source, leads added in the period and
 * leads moved to Interested, Meeting booked and Won. Admins see every lead; a
 * rep only their own leads (reporting.md 4). Like the table above, it scrolls
 * sideways inside its own box with the source column fixed, so the page
 * never scrolls sideways on a phone (all-features.md 3). CSV download and
 * the definitions of each column sit with it.
 */
export function SourceConversionTable({ data }: { data: SalesAnalytics }) {
  const { bySource, period } = data;
  const own = bySource.scope === "own";
  return (
    <section aria-labelledby="by-source-title" className="mt-8" data-source-conversion>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 id="by-source-title" className="text-lg font-bold">
            Conversion by source
          </h2>
          <p className="mt-0.5 max-w-[75ch] text-sm text-copy">
            {own
              ? "Your own leads, by where they came from: how many were added in the period and how many moved to each status."
              : "Every lead, by where it came from: how many were added in the period and how many moved to each status."}
          </p>
        </div>
        {/* Download CSV and Send to Google Sheet side by side; the Sheet's result line wraps under them. */}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <a
            href={`/api/analytics/export?${periodSearch(period)}&table=source`}
            download
            className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Download CSV
          </a>
          {/* Batch 8 merge (unit 6.5, google-sheets.md 1): the same rows as a new Google Sheet in the person's Drive. */}
          <SendToSheetButton kind="analytics_source" params={periodSearch(period)} />
        </div>
      </div>
      <div
        role="region"
        aria-label="Conversion by source"
        tabIndex={0}
        className="relative mt-3 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
          <caption className="sr-only">
            Conversion by source, {own ? "your own leads" : "every lead"}, {period.label}, US Eastern days
          </caption>
          <thead>
            <tr className="text-right align-bottom text-sm text-copy">
              <th
                scope="col"
                className="sticky left-0 z-10 w-32 max-w-[9rem] border-r border-b border-ruling bg-sheet px-3 py-2 text-left font-semibold text-carbon sm:w-44 sm:max-w-none"
              >
                Source
              </th>
              {SOURCE_CONVERSION_COLUMNS.map((key) => (
                <th key={key} scope="col" className="max-w-[7.5rem] border-b border-ruling px-3 py-2 font-normal">
                  {SOURCE_CONVERSION_LABELS[key]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bySource.rows.map((row) => (
              <tr key={row.source} data-source-row={row.source}>
                <th
                  scope="row"
                  className="sticky left-0 z-10 w-32 max-w-[9rem] border-t border-r border-ruling bg-sheet px-3 py-2 text-left align-top font-semibold break-words sm:w-44 sm:max-w-none"
                >
                  {LEAD_SOURCE_LABELS[row.source]}
                </th>
                <Cells counts={row} />
              </tr>
            ))}
            <tr data-source-row="total">
              <th
                scope="row"
                className="sticky left-0 z-10 w-32 max-w-[9rem] border-t-2 border-r border-ruling bg-pad px-3 py-2 text-left align-top font-semibold sm:w-44 sm:max-w-none"
              >
                {own ? "All your leads" : "All leads"}
              </th>
              <Cells counts={bySource.total} total />
            </tr>
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-sm text-copy md:hidden">Slide the table sideways for every column.</p>
      <details className="mt-3 rounded-panel border border-ruling bg-sheet px-4 py-3">
        <summary className="min-h-8 cursor-pointer font-semibold">How conversion by source is counted</summary>
        <dl className="mt-2 space-y-2 text-sm">
          {SOURCE_CONVERSION_COLUMNS.map((key) => (
            <div key={key}>
              <dt className="font-semibold">{SOURCE_CONVERSION_LABELS[key]}</dt>
              <dd className="text-copy">{SOURCE_CONVERSION_NOTES[key]}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-3 text-sm text-copy">
          Each lead has one source: where it first came from, set by the CRM when it was added (an admin can correct it). Leads added before
          sources were recorded are Unknown unless they came from an import. A move counts once per lead per status, as in the table above, and
          leads in Trash still count. {own ? "Only your own leads are counted (the leads you are the rep of now)." : ""}
        </p>
      </details>
    </section>
  );
}

function Cells({ counts, total = false }: { counts: SourceConversionCounts; total?: boolean }) {
  const cell = `px-3 py-2 text-right align-top tabular-nums ${total ? "border-t-2 border-ruling bg-pad font-semibold" : "border-t border-ruling"}`;
  return (
    <>
      {SOURCE_CONVERSION_COLUMNS.map((key) => {
        const value = counts[key];
        return (
          <td key={key} className={cell} data-metric={key}>
            {value === null ? <span className="text-copy">—</span> : value.toLocaleString("en-US")}
          </td>
        );
      })}
    </>
  );
}
