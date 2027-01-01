import Link from "next/link";
import { DECISION_REASON_LABELS, DECISION_REASONS, decisionsHref, type DecisionReason } from "@/lib/decision-list";
import { leadQueryToParams, type LeadQuery } from "@/lib/lead-query";
import { countDecisionReasons } from "@/server/decision-list";

/**
 * Unit 8.2 (rep-workflow-fixes.md section 2, point 1): the counted groups
 * above the Organizations table when it shows leads without a next step
 * (`?next=none`, the Overview's link) or one decision reason (`?reason=`).
 * Each group is a link to the same list narrowed to that reason, with its
 * count from the same filters (visibility included), so "Previously called ·
 * Nothing scheduled (38)" lists exactly 38. The six reasons of the sample are
 * always shown (a genuine zero is a valid answer); the rest only when they
 * have leads. "Work this list" opens the same leads in the decision list.
 */
export async function DecisionGroups({ query }: { query: LeadQuery }) {
  const counts = await countDecisionReasons(query);
  const always: DecisionReason[] = ["attempted", "stale_step", "no_owner", "review_item", "stale_agreement", "nurture"];
  const shown = DECISION_REASONS.filter((r) => always.includes(r) || counts.byReason[r] > 0);
  const href = (reason: DecisionReason | null) => {
    const params = leadQueryToParams({ ...query, noNextStep: true, reason, page: 1 });
    return `/organizations?${params.toString()}`;
  };
  const owner = query.reps.length === 1 ? query.reps[0] : null;
  const work = decisionsHref({ reason: query.reason ?? null, q: query.q, owner: owner ?? undefined });
  return (
    <section aria-labelledby="decision-groups-title" className="mt-4 rounded-panel border border-ruling bg-sheet p-3 sm:p-4" data-decision-groups>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="decision-groups-title" className="text-base font-bold">
          Why these leads need a decision <span className="font-normal text-copy tabular-nums" data-decision-total={counts.total}>({counts.total.toLocaleString("en-US")})</span>
        </h2>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <Link href={work} className="font-semibold underline underline-offset-2" data-decision-work-link>
            Work this list
          </Link>
          <Link href="/review" className="text-copy underline underline-offset-2">
            Review queue (data issues, unmatched calls)
          </Link>
        </p>
      </div>
      <ul className="mt-2 flex flex-wrap gap-2" aria-label="Decision reasons">
        <li>
          <Link
            href={href(null)}
            aria-current={query.reason ? undefined : "true"}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm ${query.reason ? "border-ruling hover:border-copy" : "border-carbon bg-carbon font-semibold text-sheet"}`}
          >
            All reasons <span className="tabular-nums">{counts.total.toLocaleString("en-US")}</span>
          </Link>
        </li>
        {shown.map((reason) => (
          <li key={reason}>
            <Link
              href={href(reason)}
              aria-current={query.reason === reason ? "true" : undefined}
              data-decision-reason={reason}
              data-decision-count={counts.byReason[reason]}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm ${query.reason === reason ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling hover:border-copy"}`}
            >
              {DECISION_REASON_LABELS[reason]} <span className="tabular-nums">{counts.byReason[reason].toLocaleString("en-US")}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
