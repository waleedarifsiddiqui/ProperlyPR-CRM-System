import type { Metadata } from "next";
import { Suspense } from "react";
import { LeaderboardView } from "@/components/goals/leaderboard-view";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { getLeaderboard } from "@/server/goals";

const section = getSection("leaderboard");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

/**
 * Leaderboard (unit 4.5a; done rule docs/done/reporting.md 13): one metric
 * at a time (calls made, meetings booked, deals won, revenue) by today, this
 * week or this month, US Eastern. `getLeaderboard` runs `requireUser()`:
 * admins get every active rep with names and numbers; a rep gets only their
 * own rank, number and the team average (no other names leave the server).
 * The choice is in the URL (`?period=today|week|month&metric=…`); with no
 * metric, the admins' default from Settings.
 */
export default function LeaderboardPage({ searchParams }: PageProps<"/leaderboard">) {
  return (
    <PageBody>
      <Suspense fallback={<LeaderboardSkeleton />}>
        <LeaderboardContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function LeaderboardContent({ searchParams }: Pick<PageProps<"/leaderboard">, "searchParams">) {
  const params = await searchParams;
  const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const board = await getLeaderboard({ period: one(params.period), metric: one(params.metric) });
  return (
    <>
      <PageHeader
        title={section.label}
        description={
          board.kind === "admin"
            ? "Every active rep, ranked on one goal at a time. Days, weeks (Monday to Sunday) and months are US Eastern."
            : "Where you stand on one goal at a time, against the team average. Days, weeks (Monday to Sunday) and months are US Eastern."
        }
      />
      <LeaderboardView board={board} />
    </>
  );
}

function LeaderboardSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading the leaderboard</p>
    </div>
  );
}
