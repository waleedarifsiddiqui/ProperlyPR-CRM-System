"use client";

import { countByReason, type BulkSummary } from "@/lib/bulk-selection";

/**
 * Pieces of the bulk bar's results for big selections (unit 3.17): the
 * skipped leads counted by reason, then listed one by one up to a limit, and
 * the panel for the CRM's own bulk actions (status, assign, Trash, CSV).
 * Everything wraps on phones.
 */

/** The skipped leads listed by name at most; the counts by reason above the list cover every one. */
const LISTED = 100;

export function SkippedList<T extends { leadId: string; organizationName: string | null; reason: string | null }>({
  items,
  textOf,
  dataAttribute,
}: {
  items: T[];
  textOf: (item: T) => string;
  /** The `data-*` attribute each row carries with its reason (kept from the panels before 3.17). */
  dataAttribute: string;
}) {
  if (!items.length) return null;
  const reasons = countByReason(items, (item) => textOf(item));
  const listed = items.slice(0, LISTED);
  return (
    <>
      {items.length > 1 && reasons.length ? (
        <ul className="mt-2 text-sm" data-skip-reasons>
          {reasons.map((r) => (
            <li key={r.reason} className="wrap-break-word">
              <span className="font-semibold tabular-nums">{r.count.toLocaleString("en-US")}</span> {r.reason}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="mt-3 divide-y divide-ruling border-y border-ruling text-[0.9375rem]">
        {listed.map((item) => (
          <li key={item.leadId} className="py-2" {...{ [dataAttribute]: item.reason ?? undefined }}>
            <span className="font-semibold wrap-break-word">{item.organizationName ?? "A lead you can't see"}</span>
            <span className="block text-sm wrap-break-word text-copy">{textOf(item)}</span>
          </li>
        ))}
      </ul>
      {items.length > listed.length ? (
        <p className="mt-2 text-sm text-copy">
          And {(items.length - listed.length).toLocaleString("en-US")} more, counted above.
        </p>
      ) : null}
    </>
  );
}

/** What a bulk Change status, Assign, Move to Trash or Download CSV did, above the table until closed. */
export function BulkSummaryPanel({ summary, onClose }: { summary: BulkSummary; onClose: () => void }) {
  return (
    <section aria-label={`${summary.action} result`} data-bulk-result className="mt-3 rounded-panel border border-ruling bg-sheet p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className={`min-w-0 font-semibold wrap-break-word ${summary.tone === "error" ? "text-stop" : ""}`} role="status">
          {summary.message}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="min-h-10 shrink-0 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
        >
          Close
        </button>
      </div>
      {summary.reasons.length ? (
        <ul className="mt-2 text-sm" data-skip-reasons>
          {summary.reasons.map((r) => (
            <li key={r.reason} className="wrap-break-word">
              <span className="font-semibold tabular-nums">{r.count.toLocaleString("en-US")}</span> {r.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The bar's progress line while a big selection is being changed in batches: count, bar and Stop. */
export function BulkProgress({
  label,
  done,
  total,
  stopping,
  onStop,
}: {
  label: string;
  done: number;
  total: number;
  stopping: boolean;
  onStop: () => void;
}) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-1 sm:basis-full" data-bulk-progress>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm font-semibold wrap-break-word" role="status" aria-live="polite">
          {label}: {done.toLocaleString("en-US")} of {total.toLocaleString("en-US")} done
          {stopping ? ". Stopping after this batch…" : ""}
        </p>
        <button
          type="button"
          onClick={onStop}
          disabled={stopping}
          className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
        >
          Stop
        </button>
      </div>
      <progress
        value={done}
        max={Math.max(1, total)}
        aria-label={`${label} progress`}
        className="h-2 w-full overflow-hidden rounded-chip [&::-moz-progress-bar]:bg-sheet [&::-webkit-progress-bar]:bg-sheet/25 [&::-webkit-progress-value]:bg-sheet"
      />
      <p className="text-xs text-sheet/80">The list stays usable meanwhile. Keep this tab open until it finishes.</p>
    </div>
  );
}
