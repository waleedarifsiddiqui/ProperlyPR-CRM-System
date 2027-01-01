"use client";

import { startTransition, useOptimistic, useState } from "react";
import type { TrashItem, TrashPage } from "@/lib/record-sections";
import { formatEasternMoment } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";
import { useTrashActions } from "./use-trash-actions";

/**
 * The Trash list (unit 1.7): deleted organizations, newest first, with who
 * moved them there and when (US Eastern), their rep and the status they will
 * come back with. "Restore" for admins, and for a rep on what they moved
 * there themselves; the row leaves at once and comes back if the server
 * refuses. Rows are cards on phones, so nothing scrolls sideways.
 */
export function TrashList({ page }: { page: TrashPage }) {
  const [restored, markRestored] = useOptimistic<Set<string>, string>(new Set(), (current, id) => new Set([...current, id]));
  const [busy, setBusy] = useState<string | null>(null);
  const { restoreOne } = useTrashActions();

  const restore = (item: TrashItem) => {
    setBusy(item.organizationId);
    startTransition(async () => {
      markRestored(item.organizationId);
      await restoreOne(item.organizationId, item.name);
      setBusy(null);
    });
  };

  const items = page.items.filter((i) => !restored.has(i.organizationId));
  const left = page.total - (page.items.length - items.length);
  if (left <= 0) {
    return (
      <div className="mt-6 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center" data-tour="trash-list">
        <p className="text-base font-semibold">Trash is empty</p>
        <p className="mt-1 text-sm text-copy">
          Organizations moved to Trash from their record, the lead sheet or the table land here and can be restored.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-6" data-tour="trash-list">
      <p className="text-sm text-copy" aria-live="polite">
        {left.toLocaleString("en-US")} {left === 1 ? "organization" : "organizations"} in Trash.
        {page.total > page.items.length ? ` Showing the latest ${page.items.length}.` : ""} Nothing here is deleted for good.
      </p>
      <ul aria-label="Trash" className="mt-3 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
        {items.map((item) => (
          <li
            key={item.organizationId}
            data-trash-item={item.organizationId}
            className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <p className="font-semibold break-words">{item.name}</p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.9375rem]">
                {item.status ? <StatusTag status={item.status} /> : <span className="text-copy">No lead</span>}
                {item.doNotCall ? <DoNotCallMark /> : null}
                <span className="text-copy">
                  {item.assignedRepName ? `Rep: ${item.assignedRepName}` : "Unassigned"}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-copy">
                Moved to Trash {formatEasternMoment(item.deletedAt)}
                {item.deletedByYou ? " by you" : item.deletedByName ? ` by ${item.deletedByName}` : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center">
              {item.canRestore ? (
                <button
                  type="button"
                  onClick={() => restore(item)}
                  disabled={busy === item.organizationId}
                  aria-label={`Restore ${item.name}`}
                  className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-50"
                >
                  Restore
                </button>
              ) : (
                <span className="text-xs text-copy">The person who moved it here or an admin can restore it</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
