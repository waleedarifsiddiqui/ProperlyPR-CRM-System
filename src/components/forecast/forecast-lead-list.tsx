import Link from "next/link";
import { StatusTag } from "@/components/leads/status";
import { formatMoney, leadsLabel, type ForecastLeadList } from "@/lib/forecast";
import { formatLongDate } from "@/lib/time";

/**
 * A list of the leads behind a number (done rule reporting.md 10, "the leads
 * behind each number"): organization (opens the record), rep (admins only),
 * status, value, probability, weighted value and expected close date, at most
 * FORECAST_LIST_LIMIT rows with "See all" opening the filtered Organizations
 * list. Scrolls sideways inside its own box with the organization fixed, so
 * the page never does on a phone.
 */
export function ForecastLeadList({
  list,
  label,
  seeAllHref,
  showRep,
  showWeighted = true,
  empty,
}: {
  list: ForecastLeadList;
  label: string;
  /** The full filtered list, or null when the Organizations list can't express it. */
  seeAllHref: string | null;
  showRep: boolean;
  showWeighted?: boolean;
  empty: string;
}) {
  if (!list.total) return <p className="mt-2 text-sm text-copy">{empty}</p>;
  return (
    <>
      <div
        role="region"
        aria-label={label}
        tabIndex={0}
        className="relative mt-2 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
          <caption className="sr-only">{label}</caption>
          <thead>
            <tr className="text-left text-sm text-copy">
              <th scope="col" className="sticky left-0 z-10 w-36 max-w-[10rem] border-r border-b border-ruling bg-sheet px-3 py-2 font-normal sm:w-56 sm:max-w-none">
                Organization
              </th>
              {showRep ? <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">Rep</th> : null}
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">Status</th>
              <th scope="col" className="border-b border-ruling px-3 py-2 text-right font-normal">Value</th>
              {showWeighted ? (
                <>
                  <th scope="col" className="border-b border-ruling px-3 py-2 text-right font-normal">Probability</th>
                  <th scope="col" className="border-b border-ruling px-3 py-2 text-right font-normal">Weighted</th>
                </>
              ) : null}
              <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">Expected close</th>
            </tr>
          </thead>
          <tbody>
            {list.leads.map((lead) => (
              <tr key={lead.leadId} data-lead={lead.leadId}>
                <th scope="row" className="sticky left-0 z-10 w-36 max-w-[10rem] border-t border-r border-ruling bg-sheet px-3 py-2 text-left font-semibold sm:w-56 sm:max-w-none">
                  <Link href={`/organizations/${lead.organizationId}`} className="break-words underline-offset-2 hover:underline">
                    {lead.organizationName}
                  </Link>
                </th>
                {showRep ? <td className="border-t border-ruling px-3 py-2">{lead.repName ?? <span className="text-copy">Unassigned</span>}</td> : null}
                <td className="border-t border-ruling px-3 py-2">
                  <StatusTag status={lead.status} />
                </td>
                <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">{formatMoney(lead.value)}</td>
                {showWeighted ? (
                  <>
                    <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">{lead.probability}%</td>
                    <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">{formatMoney(lead.weighted)}</td>
                  </>
                ) : null}
                <td className="border-t border-ruling px-3 py-2 whitespace-nowrap">
                  {lead.expectedCloseDate ? formatLongDate(lead.expectedCloseDate) : <span className="text-copy">None</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.total > list.leads.length ? (
        <p className="mt-2 text-sm text-copy">
          Showing the largest {list.leads.length} of {leadsLabel(list.total)}.{" "}
          {seeAllHref ? (
            <Link href={seeAllHref} className="font-semibold text-carbon underline underline-offset-2">
              See all
            </Link>
          ) : null}
        </p>
      ) : seeAllHref ? (
        <p className="mt-2 text-sm">
          <Link href={seeAllHref} className="font-semibold underline underline-offset-2">
            {list.total === 1 ? "Open this lead in Organizations" : `Open these ${leadsLabel(list.total)} in Organizations`}
          </Link>
        </p>
      ) : null}
    </>
  );
}
