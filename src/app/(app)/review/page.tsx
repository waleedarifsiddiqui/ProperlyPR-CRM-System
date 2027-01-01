import type { Metadata } from "next";
import { Suspense } from "react";
import { ReviewFilter } from "@/components/review/review-filter";
import { ReviewList } from "@/components/review/review-list";
import { DecisionReturnLink } from "@/components/decisions/decision-return-link";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { listReviewItems, parseReviewReason } from "@/server/review";

const section = getSection("review");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Records that need a person to look at them, grouped by reason: phone numbers that match a do-not-call lead (outreach to that lead is paused until the item is resolved), organizations that may already be in the CRM, reps the CSV named but who aren't in the team, missing or shared phone numbers, rows that couldn't be imported, and JustCall calls whose number matched no organization or several (admins also see JustCall calls made with a lead marked do not call). Fix the record, or attach the call, then it leaves this list.";

/**
 * Review (unit 1.4, filter by reason in 1.7). Admins see every unresolved
 * item; reps see items on their own and unassigned leads, never other reps'
 * organization names (src/server/review.ts). Items on organizations in Trash
 * are left out. Calls that matched no lead or several are for admins and the
 * rep who made or took the call, with the call and the ways to sort it out
 * (unit 2.2, src/server/call-review.ts). Calls with do-not-call leads
 * (`dnc_call`, unit 2.11) are for admins only.
 */
export default function ReviewPage({ searchParams }: PageProps<"/review">) {
  return (
    <PageBody>
      <Suspense fallback={<ReviewSkeleton />}>
        <ReviewContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function ReviewContent({ searchParams }: Pick<PageProps<"/review">, "searchParams">) {
  const params = await searchParams;
  // Unit 8.2: `?item=` lists one specific item (opened from "Leads needing a decision").
  const item = typeof params.item === "string" ? params.item : null;
  const { groups, total, counts, reason } = await listReviewItems({ reason: parseReviewReason(params.reason), item });
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      {/* Unit 8.2: opened from "Leads needing a decision" (?from=), the way back to that list. */}
      <DecisionReturnLink from={params.from} item={item} />
      <ReviewFilter counts={counts} reason={reason} />
      {/* A new list per filter, so items resolved under one filter don't linger in another. */}
      <ReviewList key={`${reason ?? "all"}:${item ?? ""}`} groups={groups} total={total} />
    </>
  );
}

function ReviewSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading review items</p>
    </div>
  );
}
