import type { Metadata } from "next";
import { io } from "next/cache";
import Link from "next/link";
import { Suspense } from "react";
import { AnalyticsSource } from "@/components/analytics/definitions";
import { PeriodPicker } from "@/components/analytics/period-picker";
import { PersonDetail } from "@/components/analytics/person-detail";
import { PageBody, PageHeader } from "@/components/shell/page";
import { parsePeriod, periodSearch } from "@/lib/analytics";
import { getPersonAnalytics } from "@/server/analytics";
import { NotFoundError } from "@/server/errors";

export const metadata: Metadata = {
  title: "Sales Analytics",
  description: "One person's calls, conversions, follow-up discipline, emails and call coaching for a period, with the team average and the last eight weeks.",
};

/**
 * One person's Sales Analytics (unit 4.3a). `getPersonAnalytics` runs
 * `requireUser()`: admins may open anyone approved, a rep only themselves;
 * anything else reads "not found" (done rule reporting.md 4). The id and the
 * period are runtime data, so the content streams in a Suspense boundary.
 */
export default function PersonAnalyticsPage({ params, searchParams }: PageProps<"/sales-analytics/[userId]">) {
  return (
    <PageBody wide>
      <Suspense fallback={<DetailSkeleton />}>
        <DetailContent params={params} searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function DetailContent({ params, searchParams }: Pick<PageProps<"/sales-analytics/[userId]">, "params" | "searchParams">) {
  const [{ userId }, search] = await Promise.all([params, searchParams]);
  // "Today" is read from the clock: request time (node_modules/next/dist/docs/app/api-reference/functions/io.md).
  await io();
  const period = parsePeriod(search);
  const back = `/sales-analytics?${periodSearch(period)}`;
  let data;
  try {
    data = await getPersonAnalytics(userId, period);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return (
        <div className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
          <p className="text-base font-semibold">{error.message}</p>
          <p className="mt-4">
            <Link href={back} className="inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
              Back to Sales Analytics
            </Link>
          </p>
        </div>
      );
    }
    throw error;
  }
  const own = data.viewerRole !== "admin";
  return (
    <>
      <p className="mb-2 text-sm">
        <Link href={back} className="font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline">
          Sales Analytics
        </Link>
      </p>
      <PageHeader
        title={own ? "Your numbers" : data.person.name}
        description={
          own
            ? "Your calls, conversions, follow-up discipline, emails and call coaching for the period, next to the team average, with the last eight weeks."
            : `${data.person.name}'s calls, conversions, follow-up discipline, emails and call coaching for the period, next to the team average, with the last eight weeks.`
        }
      />
      <PeriodPicker period={period} basePath={`/sales-analytics/${data.person.id}`} />
      {period.notice ? (
        <p role="status" className="mt-3 rounded-panel bg-stop-wash px-3 py-2 text-sm text-stop">
          {period.notice}
        </p>
      ) : null}
      <p className="mt-4 text-sm text-copy" data-period-label>
        <span className="font-semibold text-carbon">{period.label}</span>, US Eastern days.
      </p>
      <PersonDetail data={data} />
      <AnalyticsSource />
    </>
  );
}

function DetailSkeleton() {
  return (
    <div aria-busy="true">
      <span className="block h-4 w-32 rounded-chip bg-wash" />
      <span className="mt-3 block h-9 w-64 max-w-full rounded-chip bg-wash" />
      <span className="mt-6 block h-72 rounded-panel bg-wash" />
      <p className="sr-only">Loading</p>
    </div>
  );
}
