import Link from "next/link";
import type { ReviewReason } from "@/lib/import-types";

/**
 * Review's filter by reason (unit 1.7): "All" plus one chip per reason that
 * has open items, each with its count. Plain links (`?reason=`), so a filtered
 * view can be shared and the back button works. Wraps on phones.
 */
export function ReviewFilter({
  counts,
  reason,
}: {
  counts: { reason: ReviewReason; label: string; total: number }[];
  reason: ReviewReason | null;
}) {
  if (counts.length === 0) return null;
  const all = counts.reduce((n, c) => n + c.total, 0);
  const chip = (active: boolean) =>
    `inline-flex min-h-10 max-w-full items-center gap-1.5 rounded-chip border px-3 text-sm font-semibold ${
      active ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet hover:border-copy"
    }`;
  return (
    <nav aria-label="Filter by reason" className="mt-5" data-tour="review-filter">
      <ul className="flex flex-wrap gap-2">
        <li>
          <Link href="/review" aria-current={reason === null ? "page" : undefined} className={chip(reason === null)}>
            All <span className={reason === null ? "" : "text-copy"}>{all.toLocaleString("en-US")}</span>
          </Link>
        </li>
        {counts.map((c) => (
          <li key={c.reason} className="min-w-0">
            <Link
              href={`/review?reason=${c.reason}`}
              aria-current={reason === c.reason ? "page" : undefined}
              className={chip(reason === c.reason)}
            >
              <span className="truncate">{c.label}</span>{" "}
              <span className={reason === c.reason ? "" : "text-copy"}>{c.total.toLocaleString("en-US")}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
