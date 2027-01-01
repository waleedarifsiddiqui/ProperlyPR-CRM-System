import Link from "next/link";
import { forecastHref, formatMoney, leadsLabel, monthListHref, type ForecastRow, type ForecastView } from "@/lib/forecast";

/**
 * The admins' table (done rules reporting.md 4 and 10): one row per person
 * (and Unassigned when it has numbers) × the three months, Weighted / Best
 * case / Won so far in each, then Team. A name filters the page to that
 * person (`?rep=`); every number opens the leads behind it. The table
 * scrolls sideways inside its own box with the person column fixed, as Sales
 * Analytics' does, so the page never scrolls sideways on a phone
 * (all-features.md rule 3).
 */
export function ForecastTable({ view, rows }: { view: ForecastView; rows: ForecastRow[] }) {
  const selected = view.scope.kind === "person" ? view.scope.person.id : null;
  return (
    <div
      role="region"
      aria-label="Forecast by person"
      tabIndex={0}
      className="relative mt-3 max-w-full overflow-x-auto rounded-panel border border-ruling bg-sheet focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      data-forecast-table
    >
      <table className="min-w-max border-separate border-spacing-0 text-[0.9375rem]">
        <caption className="sr-only">Each person&apos;s forecast and the team&apos;s, by expected close month (US Eastern months)</caption>
        <thead>
          <tr className="text-left align-bottom">
            <th
              scope="col"
              rowSpan={2}
              className="sticky left-0 z-10 w-32 max-w-[9rem] border-r border-b border-ruling bg-sheet px-3 py-2 font-semibold sm:w-44 sm:max-w-none"
            >
              Person
            </th>
            {view.months.map((month) => (
              <th key={month.key} scope="colgroup" colSpan={3} className="border-b border-l border-ruling px-3 pt-2 pb-1 font-semibold">
                {month.label}
              </th>
            ))}
          </tr>
          <tr className="text-right align-bottom text-sm text-copy">
            {view.months.map((month) =>
              ["Weighted", "Best case", "Won so far"].map((label, i) => (
                <th key={`${month.key}-${label}`} scope="col" className={`border-b border-ruling px-3 py-2 font-normal ${i === 0 ? "border-l" : ""}`}>
                  {label}
                </th>
              )),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const team = row.kind === "team";
            const id = row.person?.id ?? null;
            const isSelected = id !== null && id === selected;
            const cellBase = `px-3 py-2 text-right align-top tabular-nums ${
              team ? "border-t-2 border-ruling bg-pad font-semibold" : isSelected ? "border-t border-ruling bg-wash" : "border-t border-ruling"
            }`;
            return (
              <tr key={id ?? "team"} data-row={team ? "team" : "person"} data-person={id ?? undefined} aria-current={isSelected ? "true" : undefined}>
                <th
                  scope="row"
                  className={`sticky left-0 z-10 w-32 max-w-[9rem] border-r border-ruling px-3 py-2 text-left align-top font-semibold sm:w-44 sm:max-w-none ${
                    team ? "border-t-2 bg-pad" : isSelected ? "border-t bg-wash" : "border-t bg-sheet"
                  }`}
                >
                  {row.person ? (
                    <Link href={forecastHref({ rep: row.person.id })} className="break-words underline-offset-2 hover:underline">
                      {row.person.name}
                      {row.person.id === view.viewerId ? <span className="font-normal text-copy"> (you)</span> : null}
                    </Link>
                  ) : (
                    <Link href={forecastHref({})} className="underline-offset-2 hover:underline">
                      Team
                    </Link>
                  )}
                  {row.person?.role === "admin" ? <span className="block text-xs font-normal text-copy">Admin</span> : null}
                  {row.person?.accountNote ? (
                    <span className="block text-xs font-normal text-copy">Account {row.person.accountNote}</span>
                  ) : null}
                </th>
                {view.months.map((month, i) => {
                  const cell = row.cells[i];
                  const list = monthListHref(id, month);
                  const who = row.person?.name ?? "Team";
                  return [
                    <td key={`${month.key}-w`} className={`${cellBase} border-l border-l-ruling`} data-month={month.key} data-number="weighted">
                      <CellLink href={list} label={`${who}, weighted, ${month.label}`} amount={cell.weighted} count={cell.openCount} />
                    </td>,
                    <td key={`${month.key}-b`} className={cellBase} data-month={month.key} data-number="best-case">
                      <CellLink href={list} label={`${who}, best case, ${month.label}`} amount={cell.bestCase} count={cell.openCount} />
                    </td>,
                    <td key={`${month.key}-won`} className={cellBase} data-month={month.key} data-number="won">
                      {cell.wonSoFar === null ? (
                        <span className="text-copy">—</span>
                      ) : (
                        <CellLink
                          href={forecastHref({ rep: id, month: month.key }, "won")}
                          label={`${who}, won so far, ${month.label}`}
                          amount={cell.wonSoFar}
                          count={cell.wonCount}
                        />
                      )}
                    </td>,
                  ];
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CellLink({ href, label, amount, count }: { href: string; label: string; amount: number; count: number }) {
  return (
    <Link href={href} className="group inline-block" aria-label={`${label}: ${formatMoney(amount)}, ${leadsLabel(count)}. Open the list.`}>
      <span className="block underline-offset-2 group-hover:underline">{formatMoney(amount)}</span>
      <span className="block text-xs font-normal text-copy">{leadsLabel(count)}</span>
    </Link>
  );
}
