import Link from "next/link";
import {
  forecastHref,
  formatMoney,
  leadsLabel,
  monthListHref,
  type ForecastCell,
  type ForecastMonth,
  type ForecastView,
} from "@/lib/forecast";

/**
 * The three month cards (done rule reporting.md 10): Weighted total, Best
 * case and Won so far for the page's scope, each with the count of leads
 * behind it and a link to them (rule 6's spirit). One column on a phone,
 * three side by side from `lg`. A rep's card also shows the team's totals
 * for the month as bare numbers: the leads behind them are other people's,
 * so they link nowhere (rule 4).
 */
export function ForecastCards({ view }: { view: ForecastView }) {
  const rep = view.scope.kind === "team" ? null : view.scope.person.id;
  const repParam = view.viewerRole === "admin" ? rep : null;
  return (
    <ol className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3" aria-label="This month and the next two" data-forecast-cards data-tour="forecast-cards">
      {view.months.map((month, i) => (
        <li key={month.key} className="min-w-0 rounded-panel border border-ruling bg-sheet p-4" data-month={month.key}>
          <h2 className="text-lg font-bold">
            {month.label}
            <span className="ml-2 text-sm font-normal text-copy">{i === 0 ? "this month" : i === 1 ? "next month" : "in two months"}</span>
          </h2>
          <MonthNumbers cell={view.cards[i]} month={month} rep={rep} repParam={repParam} />
          {view.cards[i].openCount === 0 && view.openMonth?.key !== month.key ? (
            <p className="mt-3 flex min-h-10 items-center text-sm text-copy">No open lead with a value closes in {month.label}.</p>
          ) : (
            <Link
              href={forecastHref({ rep: repParam, month: month.key }, "month-leads")}
              className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold underline underline-offset-2"
              data-list-month={month.key}
            >
              {view.openMonth?.key === month.key ? "Listed below" : `List the ${leadsLabel(view.cards[i].openCount)}`}
            </Link>
          )}
          {view.viewerRole === "rep" ? <TeamLine cell={view.team[i]} /> : null}
        </li>
      ))}
    </ol>
  );
}

function MonthNumbers({ cell, month, rep, repParam }: { cell: ForecastCell; month: ForecastMonth; rep: string | null; repParam: string | null }) {
  const list = monthListHref(rep, month);
  return (
    <dl className="mt-3 grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2">
      <dt className="text-sm text-copy">Weighted total</dt>
      <dd className="text-right" data-number="weighted">
        <NumberLink href={list} label={`Weighted total for ${month.label}`} amount={cell.weighted} count={cell.openCount} big />
      </dd>
      <dt className="text-sm text-copy">Best case</dt>
      <dd className="text-right" data-number="best-case">
        <NumberLink href={list} label={`Best case for ${month.label}`} amount={cell.bestCase} count={cell.openCount} />
      </dd>
      <dt className="text-sm text-copy">Won so far</dt>
      <dd className="text-right" data-number="won">
        {cell.wonSoFar === null ? (
          <span className="text-copy" title={month.future ? "Nothing can be won in a month still to come." : "The CRM has no Won status yet."}>
            —
          </span>
        ) : (
          <NumberLink
            href={forecastHref({ rep: repParam, month: month.key }, "won")}
            label={`Won so far in ${month.label}`}
            amount={cell.wonSoFar}
            count={cell.wonCount}
          />
        )}
      </dd>
    </dl>
  );
}

function NumberLink({ href, label, amount, count, big = false }: { href: string; label: string; amount: number; count: number; big?: boolean }) {
  return (
    <Link href={href} className="group inline-block text-right" aria-label={`${label}: ${formatMoney(amount)}, ${leadsLabel(count)}. Open the list.`}>
      <span className={`block font-semibold tabular-nums underline-offset-2 group-hover:underline ${big ? "text-2xl" : "text-lg"}`}>
        {formatMoney(amount)}
      </span>
      <span className="block text-xs text-copy">{leadsLabel(count)}</span>
    </Link>
  );
}

/** A rep's card: the team's numbers for the month, no names and no links. */
function TeamLine({ cell }: { cell: ForecastCell }) {
  return (
    <p className="mt-3 border-t border-ruling pt-3 text-sm text-copy" data-team-line>
      <span className="font-semibold text-carbon">Team:</span> weighted {formatMoney(cell.weighted)} · best case {formatMoney(cell.bestCase)} ·{" "}
      {leadsLabel(cell.openCount)} · won so far {formatMoney(cell.wonSoFar)}
    </p>
  );
}
