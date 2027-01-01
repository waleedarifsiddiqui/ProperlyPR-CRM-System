import type { Metadata } from "next";
import { Suspense } from "react";
import { ActivityBlock } from "@/components/overview/activity-block";
import { ActivityListSection } from "@/components/overview/activity-list";
import { FollowUpBlock } from "@/components/overview/follow-up-block";
import { GoalBlock } from "@/components/overview/goal-block";
import { OverviewRefresh } from "@/components/overview/overview-refresh";
import { PipelineBlock } from "@/components/overview/pipeline-block";
import { PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseActivityListParams } from "@/lib/overview";
import { formatLongDate } from "@/lib/time";
import { getOverview } from "@/server/overview";

const section = getSection("overview");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? "The team at a glance: today's activity, the pipeline by status, follow-up health, the team goal and this week's leaders. Every number opens the list behind it."
    : "Where you stand today: your activity, your pipeline, your follow-up and your goals, each next to the team average. Every number of yours opens the list behind it.";
}

/**
 * Overview (unit 4.2; done rules docs/done/reporting.md 4, 5, 6 and 17).
 * `getOverview` runs `requireUser()`; admins get every person and the team,
 * a rep only their own numbers and the team average (src/server/overview.ts).
 * Every part is a server component, so nothing but the rendered view reaches
 * the browser; `OverviewRefresh` re-renders it every minute. `?list=` opens
 * the emails or meetings behind a number. Reads only.
 */
export default function OverviewPage({ searchParams }: PageProps<"/overview">) {
  return (
    <PageBody wide>
      <Suspense fallback={<OverviewSkeleton />}>
        <OverviewContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function OverviewContent({ searchParams }: Pick<PageProps<"/overview">, "searchParams">) {
  const view = await getOverview(parseActivityListParams(await searchParams));
  const admin = view.viewerRole === "admin";
  return (
    <>
      <PageHeader title={section.label} description={description(admin)} />
      <p className="mt-3 text-sm text-copy">
        {formatLongDate(view.today)}, US Eastern. <OverviewRefresh readAt={view.readAt} />
        {!admin
          ? ` Team averages divide the team's numbers by ${view.teamSize} ${view.teamSize === 1 ? "person" : "people"} (every rep, and admins with numbers here, as Sales Analytics counts them); the goal and leaderboard averages are over active reps, as the Leaderboard's are. No one else's name or numbers are shown.`
          : ""}
      </p>
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ActivityBlock activity={view.activity} />
        <FollowUpBlock followUp={view.followUp} />
      </div>
      {view.list ? <ActivityListSection list={view.list} admin={admin} /> : null}
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        <PipelineBlock pipeline={view.pipeline} admin={admin} />
        <GoalBlock goal={view.goal} leaderboard={view.leaderboard} />
      </div>
    </>
  );
}

function OverviewSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="block h-64 rounded-panel bg-wash" />
        ))}
      </div>
      <p className="sr-only">Loading the overview</p>
    </div>
  );
}
