"use client";

import { startTransition, useEffect, useId, useRef, useState } from "react";
import { listTagsAction, setLeadTagAction } from "@/app/actions/tags";
import type { LeadSummary } from "@/lib/lead-types";
import type { TagChip } from "@/lib/tags";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { TagChipView } from "./tag-chip";

/**
 * A lead's tags on the record and the slide-over (unit 3.4b; done rule
 * duplicates.md 6): chips in each tag's colour and, for anyone who may edit
 * the lead, "Add tag" (a small picker with search; tick to add, untick to
 * remove) and a remove button on each chip. The server checks the person
 * again (`setLeadTag`). Admins create the tags themselves on Settings.
 */
export function LeadTags({
  lead,
  canEdit,
  onChanged,
  heading,
}: {
  lead: Pick<LeadSummary, "id" | "organizationName" | "tags">;
  canEdit: boolean;
  onChanged?: () => void;
  heading?: React.ReactNode;
}) {
  const toast = useToast();
  const local = useLocalChanges();
  // The chips as the person last set them, until the server's summary arrives.
  const [shown, setShown] = useState<TagChip[] | null>(null);
  const [synced, setSynced] = useState(lead.tags);
  if (lead.tags !== synced) {
    setSynced(lead.tags);
    setShown(null);
  }
  const chips = shown ?? lead.tags ?? [];
  const [busy, setBusy] = useState<string | null>(null);

  const toggle = (tag: TagChip, on: boolean) => {
    setBusy(tag.id);
    const before = chips;
    setShown(on ? [...chips, tag].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" })) : chips.filter((t) => t.id !== tag.id));
    startTransition(async () => {
      local.begin(lead.id);
      let result: Awaited<ReturnType<typeof setLeadTagAction>>;
      try {
        result = await setLeadTagAction(lead.id, tag.id, on);
      } catch {
        result = { ok: false, error: "That wasn't saved. Check your connection and try again." };
      }
      setBusy(null);
      if (!result.ok) {
        setShown(before);
        toast({ message: result.error, tone: "error" });
        return;
      }
      local.apply(result.data);
      setShown(result.data.tags ?? null);
      toast({ message: on ? `Tagged ${lead.organizationName} “${tag.name}”.` : `Removed “${tag.name}” from ${lead.organizationName}.` });
      onChanged?.();
    });
  };

  return (
    <div data-lead-tags className="min-w-0">
      {heading}
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
        {chips.length ? (
          <ul aria-label="Tags" className="flex min-w-0 flex-wrap gap-1.5">
            {chips.map((t) => (
              <li key={t.id} className="min-w-0">
                <TagChipView tag={t} busy={busy === t.id} onRemove={canEdit ? () => toggle(t, false) : undefined} />
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-sm text-copy">No tags</span>
        )}
        {canEdit ? <TagPicker selected={chips} busy={busy} onToggle={toggle} /> : null}
      </div>
    </div>
  );
}

function TagPicker({
  selected,
  busy,
  onToggle,
}: {
  selected: TagChip[];
  busy: string | null;
  onToggle: (tag: TagChip, on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState<TagChip[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The tag list is read when the picker opens (and again each time), so a tag an admin just made shows.
  useEffect(() => {
    if (!open) return;
    let live = true;
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof listTagsAction>>;
      try {
        result = await listTagsAction();
      } catch {
        result = { ok: false, error: "The tags couldn't be loaded. Check your connection and try again." };
      }
      if (!live) return;
      if (result.ok) {
        setAll(result.data);
        setProblem(null);
      } else setProblem(result.error);
    });
    inputRef.current?.focus();
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        rootRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      live = false;
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const needle = search.trim().toLowerCase();
  const options = (all ?? []).filter((t) => !needle || t.name.toLowerCase().includes(needle));
  const has = new Set(selected.map((t) => t.id));

  return (
    <div ref={rootRef} className="sm:relative">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setSearch("");
          setOpen((o) => !o);
        }}
        className="inline-flex min-h-10 items-center rounded-chip border border-dashed border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
        data-tag-picker-open
      >
        Add tag
      </button>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label="Tags"
          className="fixed inset-x-3 bottom-3 z-[41] max-h-[60dvh] animate-rise overflow-y-auto rounded-panel border border-ruling bg-sheet p-2 shadow-[0_16px_40px_rgb(18_21_49/0.25)] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:mt-1 sm:w-72"
          data-tag-picker
        >
          <label className="block">
            <span className="sr-only">Search tags</span>
            <input
              ref={inputRef}
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search tags"
              className="min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
            />
          </label>
          {problem ? (
            <p role="alert" className="px-2 py-2 text-sm font-semibold text-stop">
              {problem}
            </p>
          ) : all === null ? (
            <p className="px-2 py-2 text-sm text-copy">Loading tags…</p>
          ) : (
            <ul className="mt-1">
              {options.length === 0 ? (
                <li className="px-2 py-2 text-sm text-copy">
                  {all.length === 0 ? "No tags yet. An admin creates them on Settings." : "No tag matches."}
                </li>
              ) : null}
              {options.map((t) => (
                <li key={t.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-chip px-2 hover:bg-wash">
                    <input
                      type="checkbox"
                      checked={has.has(t.id)}
                      disabled={busy === t.id}
                      onChange={(event) => onToggle(t, event.target.checked)}
                      className="size-4 accent-carbon"
                    />
                    <TagChipView tag={t} />
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 flex justify-end border-t border-ruling px-1 pt-2">
            <button type="button" onClick={() => setOpen(false)} className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
