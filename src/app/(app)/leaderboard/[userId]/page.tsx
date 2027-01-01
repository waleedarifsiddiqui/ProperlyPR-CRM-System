import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ScorecardView } from "@/components/goals/scorecard-view";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { NotFoundError } from "@/server/errors";
import { getScorecard } from "@/server/scorecard";

export const metadata: Metadata = {
  title: "Scorecard",
  description: "One rep's goals, pace, 4-week trend, follow-up discipline, streak and contests, for 1-on-1s.",
};

/**
 * The per-rep scorecard (unit 4.5b; done rule docs/done/reporting.md 15), at
 * /leaderboard/<userId> so it sits under the Leaderboard's sidebar entry
 * (no new navigation). `getScorecard` runs `requireUser()`: an admin opens any
 * approved rep's; a rep only their own. Anyone else gets not found, before
 * anything about the person is read. The id is runtime data, so the content
 * streams in a Suspense boundary (Cache Components).
 */
export default function ScorecardPage({ params }: PageProps<"/leaderboard/[userId]">) {
  return (
    <PageBody>
      <Suspense fallback={<ScorecardSkeleton />}>
        <ScorecardContent params={params} />
      </Suspense>
    </PageBody>
  );
}

async function ScorecardContent({ params }: Pick<PageProps<"/leaderboard/[userId]">, "params">) {
  const { userId } = await params;
  let card;
  try {
    card = await getScorecard(userId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  return (
    <>
      <Link href="/leaderboard" className="text-sm font-semibold text-copy underline-offset-2 hover:underline">
        ← Leaderboard
      </Link>
      <div className="mt-2">
        <PageHeader
          title={card.self ? "Your scorecard" : `${card.rep.name}'s scorecard`}
          description="Goals, pace, the last 4 weeks, follow-up discipline, the call streak and contests, for 1-on-1s. Days, weeks (Monday to Sunday) and months are US Eastern."
        />
      </div>
      <ScorecardView card={card} />
    </>
  );
}

function ScorecardSkeleton() {
  return (
    <div aria-busy="true">
      <span className="block h-4 w-24 rounded-chip bg-wash" />
      <span className="mt-3 block h-9 w-72 max-w-full rounded-chip bg-wash" />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading the scorecard</p>
    </div>
  );
}
