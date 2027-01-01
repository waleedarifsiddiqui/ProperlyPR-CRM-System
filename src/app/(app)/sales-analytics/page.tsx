import type { Metadata } from "next";
import { io } from "next/cache";
import { Suspense } from "react";
import { AnalyticsTable } from "@/components/analytics/analytics-table";
import { AnalyticsDefinitions, AnalyticsSource } from "@/components/analytics/definitions";
import { PeriodPicker } from "@/components/analytics/period-picker";
import { SourceConversionTable } from "@/components/analytics/source-conversion-table";
import { SendToSheetButton } from "@/components/sheets/send-to-sheet";
import { PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parsePeriod, periodSearch } from "@/lib/analytics";
import { getSalesAnalytics } from "@/server/analytics";

const section = getSection("sales-analytics");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? "Each person's calls, conversions, follow-up discipline, emails and call coaching for the period, with the team total and the last eight weeks, then conversion by lead source. Open a person for their detail."
    : "Your own calls, conversions, follow-up discipline, emails and call coaching for the period, next to the team average, with the last eight weeks, then your leads' conversion by source. Open your row for the detail.";
}

/**
 * Sales Analytics (unit 4.3a; done rules docs/done/reporting.md 4, 7, 8, 9,
 * 17). `getSalesAnalytics` runs `requireUser()`; admins get every person and
 * the team total, a rep only their own row and the team average
 * (src/server/analytics.ts). The period is in the URL (`parsePeriod`), read
 * at request time, so the content streams in a Suspense boundary (Cache
 * Components). Reads only: nothing on the page changes a lead.
 */
export default function SalesAnalyticsPage({ searchParams }: PageProps<"/sales-analytics">) {
  return (
    <PageBody wide>
      <Suspense fallback={<AnalyticsSkeleton />}>
        <AnalyticsContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function AnalyticsContent({ searchParams }: Pick<PageProps<"/sales-analytics">, "searchParams">) {
  const params = await searchParams;
  // "Today" is read from the clock, so the period is worked out at request time
  // (node_modules/next/dist/docs/app/api-reference/functions/io.md).
  await io();
  const period = parsePeriod(params);
  const data = await getSalesAnalytics(period);
  const admin = data.viewerRole === "admin";
  return (
    <>
      <PageHeader
        title={section.label}
        description={description(admin)}
        actions={
          <>
            <a
              href={`/api/analytics/export?${periodSearch(period)}`}
              download
              className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet"
            >
              Download CSV
            </a>
            {/* Unit 6.5: the same rows as a new Google Sheet in the person's Drive. */}
            <SendToSheetButton kind="analytics" params={periodSearch(period)} />
          </>
        }
      />
      <PeriodPicker period={period} basePath="/sales-analytics" />
      {period.notice ? (
        <p role="status" className="mt-3 rounded-panel bg-stop-wash px-3 py-2 text-sm text-stop">
          {period.notice}
        </p>
      ) : null}
      <p className="mt-4 text-sm text-copy" data-period-label>
        <span className="font-semibold text-carbon">{period.label}</span>, US Eastern days.
        {admin
          ? " Team total counts the team's activity together: a lead two people moved counts once, and its weekly bars include admins who were active in those weeks."
          :" Team average is the whole team's total divided by the number of people on it; no one else's name or numbers are shown."}
      </p>
      <AnalyticsTable data={data} />
      <p className="mt-2 text-sm text-copy md:hidden">Slide the table sideways for every column. Open a row for its 8-week trend.</p>
      {/* Unit 4.3b (lead-source.md 3): conversion by source, under the per-person table. */}
      <SourceConversionTable data={data} />
      <AnalyticsSource />
      <AnalyticsDefinitions />
    </>
  );
}

function AnalyticsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <div className="mt-5 flex flex-wrap gap-2">
        {[5, 6, 7, 14].map((w, i) => (
          <span key={i} className="block h-10 rounded-chip bg-wash" style={{ width: `${w}rem` }} />
        ))}
      </div>
      <span className="mt-4 block h-72 rounded-panel bg-wash" />
      <p className="sr-only">Loading Sales Analytics</p>
    </div>
  );
}
