"use client";

import { useId, useState, type FormEvent } from "react";
import { DELETE_WORD, isDeleteConfirmed, previewNames } from "@/lib/delete-confirm";

/**
 * The typed confirmation before deleting many (unit 3.22, done rules
 * `docs/done/delete-confirm.md`): says how many and names the first few
 * organizations, and its button only works once DELETE is typed exactly, in
 * capitals. It hands what was typed to `onConfirm`, which passes it to the
 * server action; the server refuses the request without it, so the disabled
 * button is never the only check.
 *
 * Styled for the table's dark bulk bar (`bg-carbon text-sheet`), like the
 * confirmation it replaces there: the field and buttons match the bar's own
 * selects and buttons. On a phone everything stacks at full width, and long
 * organization names wrap, so nothing scrolls sideways.
 */
export function TypedDeleteConfirm({
  title,
  names,
  total,
  detail,
  actionLabel,
  busyLabel,
  cancelLabel = "Cancel",
  busy,
  onConfirm,
  onCancel,
}: {
  /** The question, with the count: "Move 5 leads to Trash?" */
  title: string;
  /** Organization names, one per organization; the first few are shown, the rest counted. */
  names: string[];
  /** Unit 3.17: how many organizations, when `names` holds only the first few (a selection across pages). */
  total?: number;
  /** What happens, and how to undo it if it can be undone. */
  detail: string;
  actionLabel: string;
  busyLabel: string;
  cancelLabel?: string;
  busy: boolean;
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const ready = isDeleteConfirmed(typed);
  const which = previewNames(names, 3, total ?? names.length);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready || busy) return;
    onConfirm(typed);
  };

  return (
    <form
      onSubmit={submit}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-detail`}
      className="flex w-full min-w-0 flex-col gap-2 sm:basis-full"
      data-typed-delete
    >
      <p id={`${id}-title`} className="text-sm font-semibold break-words">
        {title}
      </p>
      <p id={`${id}-detail`} className="text-sm break-words">
        {which ? <span className="font-semibold">{which}.</span> : null} {detail}
      </p>
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <label htmlFor={`${id}-word`} className="text-sm">
          Type <span className="font-bold tracking-wide">{DELETE_WORD}</span> to confirm
        </label>
        <input
          id={`${id}-word`}
          type="text"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          autoFocus
          aria-invalid={typed !== "" && !ready}
          className="min-h-10 w-full min-w-0 rounded-chip bg-sheet px-2 text-base text-carbon sm:w-40 sm:text-sm"
        />
        <div className="grid grid-cols-2 gap-2 sm:flex">
          <button
            type="submit"
            disabled={!ready || busy}
            className="min-h-10 shrink-0 rounded-chip bg-sheet px-3 text-sm font-semibold text-carbon disabled:opacity-50"
          >
            {busy ? busyLabel : actionLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
          >
            {cancelLabel}
          </button>
        </div>
      </div>
    </form>
  );
}
