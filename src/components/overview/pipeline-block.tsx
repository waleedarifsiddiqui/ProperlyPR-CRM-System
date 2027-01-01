import Link from "next/link";
import { StatusLamp } from "@/components/leads/status";
import { formatMoney, leadsLabel } from "@/lib/forecast";
import { formatAverage, formatChange, type OverviewPipeline } from "@/lib/overview";
import { statusLabel } from "@/lib/statuses";
import { formatShortDate } from "@/lib/time";

function moneyChange(cents: number): string {
  if (cents === 0) return "$0";
  return `${cents > 0 ? "+" : "−"}${formatMoney(Math.abs(cents))}`;
}

/**
 * Pipeline by status (done rule reporting.md 5b): one row per status in
 * board order (parked statuses and Do not call too), with the count, the
 * weighted value (value × the status's probability, Won at 100%) and the
 * change since the end of last Sunday (US Eastern). The count opens the
 * Organizations list by status (a rep's: their own leads); the weighted value
 * opens the leads behind it. A rep also sees the team average per person as
 * bare numbers (rule 4). Scrolls sideways in its own box with the status fixed.
 */
export function PipelineBlock({ pipeline, admin }: { pipeline: OverviewPipeline; admin: boolean }) {
  return (
    <section aria-labelledby="pipeline-title" className="min-w-0 rounded-panel border border-ruling bg-sheet p-4" data-overview-block="pipeline" data-tour="overview-pipeline">
      <h2 id="pipeline-title" className="text-lg font-bold">
        Pipeline by status
      </h2>
      <p className="mt-1 text-sm text-copy">
        {admin ? "Every lead outside Trash" : "Your leads"}:{" "}
        <Link href={pipeline.totalHref} className="font-semibold text-carbon underline-offset-2 hover:underline" data-pipeline-total={pipeline.total.count}>
          {leadsLabel(pipeline.total.count)}
        </Link>
        , weighted {formatMoney(pipeline.total.weighted)} (the sum of the weighted values below, each opening its leads). Change
        since last week ended (midnight starting Monday, {formatShortDate(pipeline.since)}, US Eastern), rebuilt from each lead&apos;s timeline.
      </p>
      <div
        role="region"
        aria-label="Pipeline by status"
        tabIndex={0}
        className="relative mt-3 max-w-full overflow-x-auto rounded-panel border border-ruling focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem] sm:w-full">
          <caption className="sr-only">Leads and weighted value by status, with the change since last week</caption>
          <thead>
            <tr className="text-right text-sm text-copy">
              <th scope="col" className="sticky left-0 z-10 w-36 border-r border-b border-ruling bg-sheet px-3 py-2 text-left font-normal">
                Status
              </th>
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                Leads
              </th>
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                Change
              </th>
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                Weighted
              </th>
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                Change
              </th>
              {!admin ? (
                <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                  Team avg
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {pipeline.rows.map((row) => {
              const label = statusLabel(row.status);
              const countChange = row.now.count - row.then.count;
              const valueChange = row.now.weighted - row.then.weighted;
              return (
                <tr key={row.status} data-pipeline-status={row.status}>
                  <th scope="row" className="sticky left-0 z-10 w-36 border-t border-r border-ruling bg-sheet px-3 py-2 text-left font-normal">
                    <span className="inline-flex items-center gap-2">
                      <StatusLamp status={row.status} />
                      {label}
                    </span>
                  </th>
                  <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">
                    <Link
                      href={row.countHref}
                      className="font-semibold underline-offset-2 hover:underline"
                      aria-label={`${label}: ${leadsLabel(row.now.count)}. Open the list.`}
                      data-pipeline-count={row.now.count}
                    >
                      {row.now.count.toLocaleString("en-US")}
                    </Link>
                  </td>
                  <td className="border-t border-ruling px-3 py-2 text-right text-copy tabular-nums" data-pipeline-count-change={countChange} title={`${row.then.count} when last week ended`}>
                    {formatChange(countChange)}
                  </td>
                  <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">
                    <Link
                      href={row.weightedHref}
                      className="font-semibold underline-offset-2 hover:underline"
                      aria-label={`${label}: weighted ${formatMoney(row.now.weighted)} from ${leadsLabel(row.now.weightedLeads)} with a value. Open them.`}
                      data-pipeline-weighted={row.now.weighted}
                    >
                      {formatMoney(row.now.weighted)}
                    </Link>
                  </td>
                  <td
                    className="border-t border-ruling px-3 py-2 text-right text-copy tabular-nums"
                    data-pipeline-weighted-change={valueChange}
                    title={`${formatMoney(row.then.weighted)} when last week ended`}
                  >
                    {moneyChange(valueChange)}
                  </td>
                  {!admin && row.teamAverage ? (
                    <td className="border-t border-ruling px-3 py-2 text-right text-copy tabular-nums" data-pipeline-team-average={row.teamAverage.count}>
                      {formatAverage(row.teamAverage.count)} · {formatMoney(row.teamAverage.weighted)}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-sm text-copy">
        Weighted: each lead&apos;s deal value × its status&apos;s probability (Settings → Probability by status). Won counts its full value; Not
        interested, Closed for now, Do not call and leads marked do not call count $0. Changes aren&apos;t links: the list as it stood when last week ended
        can&apos;t be opened.
      </p>
    </section>
  );
}
