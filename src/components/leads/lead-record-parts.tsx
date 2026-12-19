"use client";

import { startTransition, useId, useOptimistic, useRef, useState } from "react";
import type { LeadSummary, TimelineEntry } from "@/lib/lead-types";
import { PIPELINE_ORDER, STATUS_META, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate, formatEasternTime, formatShortDate } from "@/lib/time";
import { StatusLamp, StatusTag } from "./status";
import { useLeadActions } from "./use-lead-actions";

/**
 * Pieces of the lead record shared by the slide-over (lead-slide-over.tsx)
 * and the organization page (/organizations/[id]): the inline status control,
 * the note form, the timeline and a term/value row. One implementation, so a
 * status change or a note behaves the same in both places.
 */

type StatusLead = Pick<LeadSummary, "id" | "organizationName" | "status" | "version"> & { canEdit: boolean };

/**
 * The status select. Changes save at once (with a toast and Undo); the select
 * shows the new status while saving and rolls back if the change is refused.
 */
export function LeadStatusControl({ lead, onChanged }: { lead: StatusLead; onChanged?: () => void }) {
  const { changeStatus } = useLeadActions();
  const id = useId();
  // The saved status from the action's reply, kept until the reloaded record
  // (same or newer version) arrives, so the select never flips back meanwhile.
  const [saved, setSaved] = useState<{ status: LeadStatus; version: number } | null>(null);
  const confirmed = saved && saved.version > lead.version ? saved.status : lead.status;
  const [status, setOptimisticStatus] = useOptimistic(confirmed);

  function onStatusChange(to: LeadStatus) {
    startTransition(async () => {
      setOptimisticStatus(to);
      const updated = await changeStatus({ ...lead, status: confirmed }, to);
      if (updated) {
        startTransition(() => setSaved({ status: updated.status, version: updated.version }));
        onChanged?.();
      }
    });
  }

  return (
    <>
      <label htmlFor={id} className="text-sm font-semibold">
        Status
      </label>
      <div className="mt-2 flex items-center gap-2">
        <StatusLamp status={status} className="size-3" />
        <select
          id={id}
          value={status}
          disabled={!lead.canEdit}
          onChange={(event) => onStatusChange(event.target.value as LeadStatus)}
          className="min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base font-semibold disabled:opacity-60"
        >
          {PIPELINE_ORDER.map((s) => (
            <option key={s} value={s}>
              {STATUS_META[s].label}
            </option>
          ))}
        </select>
      </div>
      {!lead.canEdit ? (
        <p className="mt-2 text-sm text-copy">Only the assigned rep or an admin can change this lead.</p>
      ) : null}
    </>
  );
}

/** "Add a note" for the lead's timeline. */
export function LeadNoteForm({
  lead,
  onAdded,
}: {
  lead: Pick<LeadSummary, "id" | "organizationName" | "status"> & { canEdit: boolean };
  onAdded?: () => void;
}) {
  const { addNote } = useLeadActions();
  const id = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = noteRef.current?.value.trim() ?? "";
    if (!text) {
      noteRef.current?.focus();
      return;
    }
    setBusy(true);
    const saved = await addNote(lead, text);
    setBusy(false);
    if (saved) {
      if (noteRef.current) noteRef.current.value = "";
      onAdded?.();
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <label htmlFor={id} className="text-sm font-semibold text-copy">
        Add a note
      </label>
      <textarea
        id={id}
        ref={noteRef}
        rows={3}
        maxLength={2000}
        disabled={!lead.canEdit}
        placeholder="What happened on the call?"
        className="mt-2 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy disabled:opacity-60"
      />
      <button
        type="submit"
        disabled={busy || !lead.canEdit}
        className="mt-2 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
      >
        {busy ? "Adding note" : "Add note"}
      </button>
    </form>
  );
}

/** The lead's timeline, newest first: status changes, notes, rep changes and edits. */
export function LeadTimeline({ entries, headingId }: { entries: TimelineEntry[]; headingId: string }) {
  return (
    <>
      <h3 id={headingId} className="text-sm font-semibold text-copy">
        Timeline
      </h3>
      {entries.length === 0 ? (
        <p className="mt-2 text-sm text-copy">Nothing has happened yet.</p>
      ) : (
        <ol aria-label="Timeline" className="mt-3 space-y-0">
          {entries.map((entry) => (
            <TimelineItem key={entry.id} entry={entry} />
          ))}
        </ol>
      )}
    </>
  );
}

function TimelineItem({ entry }: { entry: TimelineEntry }) {
  const who = entry.actorName ?? (entry.source === "import" ? "Import" : entry.source === "justcall" ? "JustCall" : "The CRM");
  let what: React.ReactNode;
  if (entry.kind === "note") {
    what = `${who} added a note`;
  } else if (entry.kind === "assignment") {
    what = `${who}: ${entry.note ?? "changed the rep"}`;
  } else if (entry.kind === "edit") {
    what = `${who}: ${entry.note ?? "edited the details"}`;
  } else if (entry.fromStatus === null) {
    what = (
      <>
        {who} added it as <StatusTag status={entry.toStatus} className="font-semibold" />
      </>
    );
  } else {
    what = (
      <>
        {who} moved it from {statusLabel(entry.fromStatus)} to{" "}
        <StatusTag status={entry.toStatus} className="font-semibold" />
      </>
    );
  }
  const at = new Date(entry.at);
  return (
    <li className="relative border-l-2 border-ruling pb-4 pl-4 last:pb-0">
      <span aria-hidden="true" className="absolute top-1.5 -left-[5px] size-2 rounded-full bg-copy" />
      <p className="text-[0.9375rem] leading-snug break-words">{what}</p>
      {entry.note && entry.kind !== "assignment" && entry.kind !== "edit" ? (
        <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed break-words whitespace-pre-line">
          {entry.note}
        </p>
      ) : null}
      <p className="mt-1 text-xs text-copy">
        <time dateTime={entry.at}>
          {formatShortDate(easternDate(at))}, {formatEasternTime(at)} ET
        </time>
      </p>
    </li>
  );
}

/** One term and its value in a ruled list. */
export function DetailRow({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 py-2.5 text-[0.9375rem]">
      <dt className="text-copy">{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

/** "EXECUTIVE DIRECTOR" → "Executive director" (CSV data is often all capitals). */
export function titleCase(text: string): string {
  return text === text.toUpperCase() ? sentenceCase(text) : text;
}

export function sentenceCase(text: string): string {
  if (text !== text.toUpperCase()) return text;
  const lower = text.toLowerCase();
  return lower.replace(/(^\s*|[.!?]\s+)([a-z])/g, (_, gap: string, ch: string) => gap + ch.toUpperCase());
}
