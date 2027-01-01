import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DecisionList } from "@/components/decisions/decision-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { parseDecisionQuery } from "@/lib/decision-list";
import { listDecisions } from "@/server/decision-list";

const TITLE = "Leads needing a decision";

export const metadata: Metadata = {
  title: TITLE,
  description: "Leads with nothing scheduled and no next step, with why, the last attempt and one useful action for each.",
};

const DESCRIPTION =
  "Leads that owe nothing and have no next step (the Overview's “Leads without a next step”), with why each needs a decision, the last attempt and its outcome. Schedule a follow-up, assign the lead, or close it with a reason; nothing here is scheduled, dialed or changed on its own. Data issues and unmatched calls stay on Review.";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2): the working list of
 * leads needing a decision. A rep sees their own leads; an admin chooses
 * Everyone, a rep or Unassigned, and sees the read-only totals by owner and
 * reason (point 6). The URL holds the filters (`?owner=&reason=&q=&sort=`),
 * so a link or a saved bookmark reproduces the list; the Organizations
 * table's `?next=none&reason=…` is the same set of leads.
 */
export default function DecisionsPage({ searchParams }: PageProps<"/organizations/decisions">) {
  return (
    <PageBody wide>
      <Suspense fallback={<DecisionsSkeleton />}>
        <DecisionsContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function DecisionsContent({ searchParams }: Pick<PageProps<"/organizations/decisions">, "searchParams">) {
  const params = await searchParams;
  const query = parseDecisionQuery(params);
  const page = await listDecisions(query);
  return (
    <>
      <PageHeader
        title={TITLE}
        description={DESCRIPTION}
        actions={
          <>
            <Link href="/organizations?next=none" className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy">
              Open in Organizations
            </Link>
            <Link href="/review" className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy" data-decision-review-link>
              Review queue
            </Link>
          </>
        }
      />
      <p className="mt-2 text-sm text-copy" data-decision-scope={page.owner}>
        Showing: <span className="font-semibold text-carbon">{page.ownerLabel}</span>
      </p>
      <DecisionList page={page} query={query} />
    </>
  );
}

function DecisionsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={TITLE} description={DESCRIPTION} />
      <ListSkeleton rows={8} />
      <p className="sr-only">Loading leads needing a decision</p>
    </div>
  );
}
