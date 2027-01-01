import Link from "next/link";
import { FOLLOW_UP_LABELS, FOLLOW_UP_METRICS, formatAverage, type FollowUpCell, type FollowUpMetric, type OverviewFollowUp } from "@/lib/overview";

const WHERE: Record<FollowUpMetric, string> = {
  overdue: "Today",
  noNextStep: "Organizations",
  unanswered: "Sales inbox",
};

function CellLink({ cell, label }: { cell: FollowUpCell; label: string }) {
  return (
    <Link href={cell.href} className="font-semibold tabular-nums underline-offset-2 hover:underline" aria-label={`${label}: ${cell.n}. Open the list.`} data-follow-up-number={cell.n}>
      {cell.n.toLocaleString("en-US")}
    </Link>
  );
}

/**
 * Follow-up health (done rule reporting.md 5c): overdue steps (as Today
 * counts them), leads without a next step (the Organizations list's "No next
 * step") and replies unanswered (the Sales inbox's Unanswered). An admin sees
 * a row per person and the whole team's lists; a rep sees their own numbers
 * with the team average per person (rule 4). Every number opens its list.
 */
export function FollowUpBlock({ followUp }: { followUp: OverviewFollowUp }) {
  const admin = followUp.people !== null;
  return (
    <section aria-labelledby="follow-up-title" className="min-w-0 rounded-panel border border-ruling bg-sheet p-4" data-overview-block="follow-up" data-tour="overview-follow-up">
      <h2 id="follow-up-title" className="text-lg font-bold">
        Follow-up health
      </h2>
      {admin ? (
        <>
          <p className="mt-1 text-sm text-copy">
            Each person&apos;s overdue steps open their work on Today; the other numbers open the Organizations list and the Sales inbox for their leads.
          </p>
          <div
            role="region"
            aria-label="Follow-up health by person"
            tabIndex={0}
            className="relative mt-3 max-w-full overflow-x-auto rounded-panel border border-ruling focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem] sm:w-full">
              <caption className="sr-only">Follow-up health by person</caption>
              <thead>
                <tr className="text-right text-sm text-copy align-bottom">
                  <th scope="col" className="sticky left-0 z-10 w-32 max-w-[9rem] border-r border-b border-ruling bg-sheet px-3 py-2 text-left font-normal sm:w-44 sm:max-w-none">
                    Person
                  </th>
                  {FOLLOW_UP_METRICS.map((m) => (
                    <th key={m} scope="col" className="max-w-[7rem] border-b border-ruling px-3 py-2 font-normal">
                      {FOLLOW_UP_LABELS[m]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {followUp.people!.map((row) => (
                  <tr key={row.person!.id} data-person={row.person!.id}>
                    <th scope="row" className="sticky left-0 z-10 w-32 max-w-[9rem] border-t border-r border-ruling bg-sheet px-3 py-2 text-left font-semibold break-words sm:w-44 sm:max-w-none">
                      {row.person!.name}
                      {row.person!.role === "admin" ? <span className="block text-xs font-normal text-copy">Admin</span> : null}
                    </th>
                    {FOLLOW_UP_METRICS.map((m) => (
                      <td key={m} className="border-t border-ruling px-3 py-2 text-right">
                        <CellLink cell={row.cells[m]} label={`${FOLLOW_UP_LABELS[m]}, ${row.person!.name}`} />
                      </td>
                    ))}
                  </tr>
                ))}
                <tr data-row="team">
                  <th scope="row" className="sticky left-0 z-10 w-32 max-w-[9rem] border-t-2 border-r border-ruling bg-pad px-3 py-2 text-left font-semibold sm:w-44 sm:max-w-none">
                    Whole team
                    <span className="block text-xs font-normal text-copy">Unassigned leads too</span>
                  </th>
                  {FOLLOW_UP_METRICS.map((m) => (
                    <td key={m} className="border-t-2 border-ruling bg-pad px-3 py-2 text-right">
                      <CellLink cell={followUp.main.cells[m]} label={`${FOLLOW_UP_LABELS[m]}, whole team`} />
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-2">
          {FOLLOW_UP_METRICS.map((m) => (
            <div key={m} className="contents" data-follow-up={m}>
              <dt className="text-[0.9375rem]">
                {FOLLOW_UP_LABELS[m]}
                <span className="block text-xs text-copy">Opens {WHERE[m]}</span>
              </dt>
              <dd className="text-right">
                <span className="text-xl">
                  <CellLink cell={followUp.main.cells[m]} label={FOLLOW_UP_LABELS[m]} />
                </span>
                <span className="block text-xs text-copy tabular-nums" data-team-average={followUp.teamAverage?.[m] ?? 0}>
                  team avg {formatAverage(followUp.teamAverage?.[m] ?? 0)}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <p className="mt-2 text-sm text-copy">
        <span className="font-semibold text-carbon">Overdue steps:</span> follow-up steps, callbacks and meetings past their time, as Today counts
        them. <span className="font-semibold text-carbon">Without a next step:</span> leads that owe nothing (no open step, no booked meeting), other
        than Won, Closed for now, Never called and leads in Trash. <span className="font-semibold text-carbon">Replies unanswered:</span> emails from
        leads with no reply sent from the CRM in the same thread since.
      </p>
    </section>
  );
}
