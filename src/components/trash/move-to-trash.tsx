"use client";

import { useId, useState } from "react";
import { useTrashActions } from "./use-trash-actions";

/**
 * "Move to Trash" for one organization (unit 1.7), on the organization record
 * and in the lead slide-over: a quiet button that opens a short confirmation
 * saying what happens and how to get it back. Shown to admins and to reps on
 * the organizations they can edit; the server checks again.
 */
export function MoveToTrash({
  organizationId,
  name,
  onTrashed,
  className = "",
}: {
  organizationId: string;
  name: string;
  onTrashed?: () => void;
  className?: string;
}) {
  const { trashOne } = useTrashActions();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`min-h-10 text-sm font-semibold text-copy underline underline-offset-2 hover:text-stop ${className}`}
      >
        Move to Trash
      </button>
    );
  }

  return (
    <div role="group" aria-labelledby={`${id}-title`} className={`rounded-panel border border-ruling bg-sheet p-3 ${className}`}>
      <p id={`${id}-title`} className="font-bold break-words">
        Move {name} to Trash?
      </p>
      <p className="mt-1 text-sm leading-relaxed">
        It leaves every list, Today, Review and downloads. Its status, do-not-call flag and timeline are kept, and it can be
        restored from Trash.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const done = await trashOne(organizationId, name);
            setBusy(false);
            if (done) {
              setOpen(false);
              onTrashed?.();
            }
          }}
          className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Moving to Trash" : "Move to Trash"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen(false)}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
