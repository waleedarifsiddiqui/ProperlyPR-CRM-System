import Link from "next/link";
import { isDecisionReturnPath } from "@/lib/decision-list";

/**
 * Unit 8.2 (rep-workflow-fixes.md section 2, point 5 and 2E): on Review,
 * opened from a lead's "Open review item" in the decision list: that one item
 * (`?item=<id>`, listed alone by `listReviewItems`), a link to every item,
 * and a link straight back to the list with its filters (`?from=`). Only a
 * path into the decision list is followed as "from".
 */
export function DecisionReturnLink({ from, item = null }: { from: string | string[] | undefined; item?: string | null }) {
  const path = Array.isArray(from) ? from[0] : from;
  const back = isDecisionReturnPath(path) ? path : null;
  if (!back && !item) return null;
  return (
    <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm" data-review-single={item ?? undefined}>
      {back ? (
        <Link href={back} className="inline-flex min-h-10 items-center font-semibold underline underline-offset-2" data-decision-return>
          ← Back to leads needing a decision
        </Link>
      ) : null}
      {item ? (
        <span className="inline-flex min-h-10 items-center text-copy">
          Showing one item.&nbsp;
          <Link href="/review" className="font-semibold text-carbon underline underline-offset-2">
            All review items
          </Link>
        </span>
      ) : null}
    </p>
  );
}
