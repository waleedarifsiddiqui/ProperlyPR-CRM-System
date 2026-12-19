import type { Metadata } from "next";
import { Suspense } from "react";
import { ReviewList } from "@/components/review/review-list";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { listReviewItems } from "@/server/review";

const section = getSection("review");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Records that need a person to look at them, grouped by reason: reps the CSV named but who aren't in the team, missing or shared phone numbers, and rows that couldn't be imported. Fix the record, then mark the item resolved.";

/**
 * Review, first version (unit 1.4). Admins see every unresolved item; reps
 * see items on their own and unassigned leads (src/server/review.ts).
 */
export default function ReviewPage() {
  return (
    <PageBody>
      <Suspense fallback={<ReviewSkeleton />}>
        <ReviewContent />
      </Suspense>
    </PageBody>
  );
}

async function ReviewContent() {
  const { groups, total } = await listReviewItems();
  return (
    <>
      <PageHeader title={section.label} description={DESCRIPTION} />
      <ReviewList groups={groups} total={total} />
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
