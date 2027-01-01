import Link from "next/link";
import { formatMoney } from "@/lib/forecast";
import { ACTIVITY_LIST_LIMIT, type ActivityList, type ActivityListKind } from "@/lib/overview";
import { formatEasternMoment } from "@/lib/time";

const INTRO: Record<ActivityListKind, string> = {
  emails: "Each email sent from the CRM, newest first.",
  meetings: "Each lead moved to Meeting booked, once, at the first move in the period, newest first.",
  goal_meetings: "Each move to Meeting booked made by the person, as the goal and the leaderboard count them (a lead moved twice counts twice), newest first.",
  won: "Each lead moved to Won by the person and still Won, outside Trash, as the goal and the leaderboard count deals won and revenue, newest first.",
};

/**
 * The rows behind an emails-sent, meetings-booked, goal-meetings or deals-won number (done rule
 * reporting.md 6): no other page lists them by when and by whom, so the
 * Overview lists them itself, as the Forecast lists its Won leads (the goal
 * lists use Goals' own definitions, so they match the goal and leaderboard counts). Newest
 * first, at most ACTIVITY_LIST_LIMIT rows. An admin sees who; a rep only
 * their own rows, and a lead that is now another rep's shows no name.
 * Scrolls sideways inside its own box with the time fixed.
 */
export function ActivityListSection({ list, admin }: { list: ActivityList; admin: boolean }) {
  const emails = list.params.list === "emails";
  const won = list.params.list === "won";
  return (
    <section id="activity-list" aria-labelledby="activity-list-title" className="mt-4 scroll-mt-4 rounded-panel border border-ruling bg-sheet p-4" data-activity-list={list.params.list}>
      <h2 id="activity-list-title" className="text-lg font-bold">
        {list.title}: {list.total.toLocaleString("en-US")}
        {won && list.valueTotal !== null ? `, ${formatMoney(list.valueTotal)}` : ""}
      </h2>
      <p className="mt-1 text-sm text-copy">
        {INTRO[list.params.list]}
        {list.total > list.rows.length ? ` The newest ${ACTIVITY_LIST_LIMIT} are listed.` : ""}{" "}
        <Link href="/overview" className="font-semibold text-carbon underline underline-offset-2">
          Hide the list
        </Link>
      </p>
      {list.rows.length === 0 ? (
        <p className="mt-2 text-sm text-copy">Nothing in this period.</p>
      ) : (
        <div
          role="region"
          aria-label={list.title}
          tabIndex={0}
          className="relative mt-2 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
            <caption className="sr-only">{list.title}</caption>
            <thead>
              <tr className="text-left text-sm text-copy">
                <th scope="col" className="sticky left-0 z-10 border-r border-b border-ruling bg-sheet px-3 py-2 font-normal">
                  When (ET)
                </th>
                <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                  Organization
                </th>
                {emails ? (
                  <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                    Subject
                  </th>
                ) : null}
                {won ? (
                  <th scope="col" className="border-b border-ruling px-3 py-2 text-right font-normal">
                    Deal value
                  </th>
                ) : null}
                {admin ? (
                  <th scope="col" className="border-b border-ruling px-3 py-2 font-normal">
                    {emails ? "Sent by" : "Moved by"}
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {list.rows.map((row) => (
                <tr key={row.key} data-activity-row={row.key}>
                  <td className="sticky left-0 z-10 border-t border-r border-ruling bg-sheet px-3 py-2 whitespace-nowrap">{formatEasternMoment(row.at)}</td>
                  <td className="max-w-[16rem] border-t border-ruling px-3 py-2 break-words">
                    {row.organization === null ? (
                      <span className="text-copy">Another rep&apos;s organization</span>
                    ) : row.organization.inTrash ? (
                      <>
                        {row.organization.name} <span className="text-xs text-copy">(in Trash)</span>
                      </>
                    ) : (
                      <Link href={`/organizations/${row.organization.id}`} className="font-semibold underline-offset-2 hover:underline">
                        {row.organization.name}
                      </Link>
                    )}
                  </td>
                  {emails ? <td className="max-w-[20rem] border-t border-ruling px-3 py-2 break-words">{row.subject ?? <span className="text-copy">—</span>}</td> : null}
                  {won ? <td className="border-t border-ruling px-3 py-2 text-right tabular-nums">{row.value === null ? <span className="text-copy">None</span> : formatMoney(row.value)}</td> : null}
                  {admin ? <td className="border-t border-ruling px-3 py-2">{row.byName ?? <span className="text-copy">—</span>}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
