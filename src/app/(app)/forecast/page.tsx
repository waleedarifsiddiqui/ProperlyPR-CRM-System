import type { Metadata } from "next";
import { io } from "next/cache";
import Link from "next/link";
import { Suspense } from "react";
import { ForecastCards } from "@/components/forecast/forecast-cards";
import { ForecastLeadList } from "@/components/forecast/forecast-lead-list";
import { ForecastTable } from "@/components/forecast/forecast-table";
import { SendToSheetButton } from "@/components/sheets/send-to-sheet";
import { PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import {
  forecastHref,
  formatMoney,
  leadsLabel,
  monthListHref,
  organizationsHref,
  parseForecastParams,
  type ForecastView,
} from "@/lib/forecast";
import { addDays, formatLongDate } from "@/lib/time";
import { getForecast } from "@/server/forecast";

const section = getSection("forecast");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? "Open deals by expected close month, this month and the next two: the weighted total, the best case and what was won, per person and for the team. Every number opens the leads behind it."
    : "Your open deals by expected close month, this month and the next two: the weighted total, the best case and what you won, next to the team's totals. Every number of yours opens the leads behind it.";
}

/**
 * Forecast (unit 4.4; done rules docs/done/reporting.md 4, 6, 10 and 17).
 * `getForecast` runs `requireUser()`; admins get every person and the team
 * (and `?rep=` narrows the cards and lists to one person), a rep only their
 * own numbers and the team's totals (src/server/forecast.ts). `?month=`
 * lists a month's leads. Every part is a server component, so nothing but
 * the rendered view reaches the browser. Reads only: nothing on the page
 * changes a lead.
 */
export default function ForecastPage({ searchParams }: PageProps<"/forecast">) {
  return (
    <PageBody wide>
      <Suspense fallback={<ForecastSkeleton />}>
        <ForecastContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function ForecastContent({ searchParams }: Pick<PageProps<"/forecast">, "searchParams">) {
  const params = await searchParams;
  // "This month" is read from the clock, so it is worked out at request time
  // (node_modules/next/dist/docs/app/api-reference/functions/io.md).
  await io();
  const view = await getForecast(parseForecastParams(params));
  const admin = view.viewerRole === "admin";
  const scopeRep = view.scope.kind === "team" ? null : view.scope.person.id;
  // Links to the Organizations list: a person's leads (`rep=`), or everything an admin sees.
  const listRep = scopeRep;
  // Links back to this page keep `?rep=` for admins only (a rep's page is always their own).
  const pageRep = admin ? scopeRep : null;
  return (
    <>
      <PageHeader
        title={section.label}
        description={description(admin)}
        actions={
          <>
            <a
              href="/api/forecast/export"
              download
              className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet"
            >
              Download CSV
            </a>
            {/* Unit 6.5: the same rows as a new Google Sheet in the person's Drive. */}
            <SendToSheetButton kind="forecast" params="" />
          </>
        }
      />
      {view.notice ? (
        <p role="status" className="mt-3 rounded-panel bg-stop-wash px-3 py-2 text-sm text-stop">
          {view.notice}
        </p>
      ) : null}
      <p className="mt-4 text-sm text-copy" data-scope>
        {view.scope.kind === "team" ? (
          <span className="font-semibold text-carbon">Whole team</span>
        ) : (
          <>
            <span className="font-semibold text-carbon">{admin ? view.scope.person.name : "Your leads"}</span>
            {admin ? (
              <>
                {" "}
                ·{" "}
                <Link href={forecastHref({ month: view.openMonth?.key ?? null })} className="font-semibold text-carbon underline underline-offset-2">
                  Show the whole team
                </Link>
              </>
            ) : null}
          </>
        )}
        {" "}· as of {formatLongDate(view.today)}, US Eastern months, by expected close date.
      </p>

      <ForecastCards view={view} />

      {admin && view.table ? (
        <section className="mt-8" aria-labelledby="by-person" data-tour="forecast-by-person">
          <h2 id="by-person" className="text-lg font-bold">
            By person
          </h2>
          <p className="mt-1 text-sm text-copy">Open a name to see that person&apos;s months, leads and undated deals above. Team adds up every row.</p>
          <ForecastTable view={view} rows={view.table} />
          <p className="mt-2 text-sm text-copy md:hidden">Slide the table sideways for every month.</p>
        </section>
      ) : null}

      {view.openMonth && view.monthLeads ? (
        <section className="mt-8 scroll-mt-4" id="month-leads" aria-labelledby="month-leads-title">
          <h2 id="month-leads-title" className="text-lg font-bold">
            Closing in {view.openMonth.label}: {leadsLabel(view.monthLeads.total)}
          </h2>
          <p className="mt-1 text-sm text-copy">
            Open leads with a value and an expected close date in {view.openMonth.label}, largest weighted value first.{" "}
            <Link href={forecastHref({ rep: pageRep })} className="font-semibold text-carbon underline underline-offset-2">
              Hide the list
            </Link>
          </p>
          <ForecastLeadList
            list={view.monthLeads}
            label={`Leads closing in ${view.openMonth.label}`}
            seeAllHref={monthListHref(listRep, view.openMonth)}
            showRep={admin}
            empty={`No open lead with a value is expected to close in ${view.openMonth.label}.`}
          />
          {view.wonLeads ? (
            <div id="won" className="mt-6 scroll-mt-4">
              <h3 className="font-bold">
                Won in {view.openMonth.label}: {leadsLabel(view.wonLeads.total)}
              </h3>
              <p className="mt-1 text-sm text-copy">
                Leads moved to Won this month (US Eastern) and still Won, with their value. The Organizations list can&apos;t filter by when a lead
                was won, so open each one from here.
              </p>
              <ForecastLeadList
                list={view.wonLeads}
                label={`Leads won in ${view.openMonth.label}`}
                seeAllHref={null}
                showRep={admin}
                showWeighted={false}
                empty={`Nothing won in ${view.openMonth.label} yet.`}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="mt-8" aria-labelledby="undated" data-undated data-tour="forecast-undated">
        <h2 id="undated" className="text-lg font-bold">
          Undated: {leadsLabel(view.undated.total)}, {formatMoney(view.undated.value)}
        </h2>
        <p className="mt-1 text-sm text-copy">
          Open leads with a deal value but no expected close date. They are in none of the totals above; give them a date on the record to put them in
          a month.
        </p>
        <ForecastLeadList
          list={view.undated}
          label="Undated leads"
          seeAllHref={organizationsHref({ rep: listRep, deal: "has", close: "none" })}
          showRep={admin}
          showWeighted={false}
          empty="Every open lead with a value has an expected close date."
        />
      </section>

      <Footnotes view={view} listRep={listRep} />
    </>
  );
}

function Footnotes({ view, listRep }: { view: ForecastView; listRep: string | null }) {
  const first = view.months[0];
  const last = view.months[view.months.length - 1];
  return (
    <section className="mt-8 border-t border-ruling pt-4 text-sm text-copy" aria-label="What the forecast leaves out and how it counts">
      <ul className="list-disc space-y-1.5 pl-5">
        <li data-no-value>
          Leads without a deal value are not in the forecast at all:{" "}
          <Link href={organizationsHref({ rep: listRep, deal: "none" })} className="font-semibold text-carbon underline underline-offset-2">
            {view.noValueCount.toLocaleString("en-US")} open {view.noValueCount === 1 ? "lead" : "leads"} without a value
          </Link>
          .
        </li>
        {view.before.count ? (
          <li>
            Also left out:{" "}
            <Link
              href={organizationsHref({ rep: listRep, deal: "has", close: { to: addDays(first.from, -1) } })}
              className="font-semibold text-carbon underline underline-offset-2"
            >
              {leadsLabel(view.before.count)} ({formatMoney(view.before.value)})
            </Link>{" "}
            still open with an expected close date before {first.label}.
          </li>
        ) : null}
        {view.after.count ? (
          <li>
            Also left out:{" "}
            <Link href={organizationsHref({ rep: listRep, deal: "has", close: { from: addDays(last.to, 1) } })} className="font-semibold text-carbon underline underline-offset-2">
              {leadsLabel(view.after.count)} ({formatMoney(view.after.value)})
            </Link>{" "}
            with an expected close date after {last.label}.
          </li>
        ) : null}
        {!view.wonAvailable ? (
          <li>Won so far shows — because the CRM has no Won status yet, so no lead can be moved to Won. It counts as soon as one is added.</li>
        ) : (
          <li>Won so far shows — for months still to come. A lead moved to Won without a deal value isn&apos;t in Won so far.</li>
        )}
        <li>
          <span className="font-semibold text-carbon">Weighted total:</span> each open lead&apos;s value × its status&apos;s probability from Settings →
          Probability by status. <span className="font-semibold text-carbon">Best case:</span> the full value of the same leads.{" "}
          <span className="font-semibold text-carbon">Open</span> means not Won, not Not interested, Closed for now or Do not call, not marked do not
          call and not in Trash; closed leads keep their value on the record but count 0 here.
        </li>
        {view.viewerRole === "rep" ? (
          <li>The team&apos;s totals include every rep&apos;s leads and unassigned ones; no one else&apos;s name, numbers or leads are shown.</li>
        ) : (
          <li>A person&apos;s numbers are the leads assigned to them now; leads with no rep are on the Unassigned row.</li>
        )}
      </ul>
    </section>
  );
}

function ForecastSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-4 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <span key={i} className="block h-56 rounded-panel bg-wash" />
        ))}
      </div>
      <span className="mt-8 block h-48 rounded-panel bg-wash" />
      <p className="sr-only">Loading the forecast</p>
    </div>
  );
}
