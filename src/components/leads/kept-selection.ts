"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { QuerySelection } from "@/lib/bulk-selection";

/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md 7B, "the same authorized row,
 * order, page and selection" through a reload): a list's selection, kept for
 * this tab in sessionStorage, so a reload with a lead open, or leaving the
 * list and coming back in the same tab, brings the ticked rows and a
 * "Select all N matching" selection back.
 *
 * One selection per person and list page (key `ppcrm:selection:<user id>:<path>`),
 * tied to the list's filters and sort (`listKey`, the same string "Select all"
 * resolves on the server): showing the list with another filter or sort drops
 * it, as the table dropped a selection on a filter change before, whichever
 * way the filters changed. Only lead and organization ids and the first few
 * organization names are kept, never other lead data; the tab's storage goes
 * when the tab closes. What is shown is still checked against the rows on
 * screen (a kept tick on a lead that has left the list shows nothing), and the
 * server checks every bulk action as before.
 *
 * The server render and hydration see no selection (the browser's storage isn't
 * known there); the kept one appears right after (useSyncExternalStore).
 */

interface Kept {
  key: string;
  ids: string[];
  query: QuerySelection | null;
}

type Update<T> = T | ((current: T) => T);

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function read(storageKey: string): string | null {
  try {
    return window.sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function parseQuery(v: unknown): QuerySelection | null {
  if (!v || typeof v !== "object") return null;
  const q = v as Record<string, unknown>;
  if (
    typeof q.key !== "string" ||
    (q.mode !== "all" && q.mode !== "top") ||
    typeof q.requested !== "number" ||
    !isStrings(q.leadIds) ||
    !isStrings(q.organizationIds) ||
    q.organizationIds.length !== q.leadIds.length ||
    typeof q.organizationCount !== "number" ||
    !isStrings(q.firstNames) ||
    typeof q.matching !== "number"
  ) {
    return null;
  }
  return {
    key: q.key,
    mode: q.mode,
    requested: q.requested,
    leadIds: q.leadIds,
    organizationIds: q.organizationIds,
    organizationCount: q.organizationCount,
    firstNames: q.firstNames,
    matching: q.matching,
  };
}

/** The kept selection, or null for anything missing or malformed (edited by hand, an older shape). */
export function parseKept(raw: string | null): Kept | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.key !== "string" || !isStrings(p.ids)) return null;
  return { key: p.key, ids: p.ids, query: parseQuery(p.query) };
}

function write(storageKey: string, kept: Kept) {
  try {
    if (kept.ids.length === 0 && !kept.query) window.sessionStorage.removeItem(storageKey);
    else window.sessionStorage.setItem(storageKey, JSON.stringify(kept));
  } catch {
    // Storage full or blocked: the selection lasts until the page goes, as before.
  }
  for (const listener of [...listeners]) listener();
}

/**
 * The list's ticked rows and selection across pages, with setters shaped like
 * useState's (a value or an updater).
 */
export function useKeptSelection(storageKey: string, listKey: string) {
  const raw = useSyncExternalStore(subscribe, () => read(storageKey), () => null);
  const kept = useMemo(() => parseKept(raw), [raw]);
  const mine = kept && kept.key === listKey ? kept : null;
  // Another filter or sort is another list: a selection kept from the old one is dropped, however the list changed
  // (the filter chips, the search, the sort, a saved view, a link), so changing back doesn't bring it back.
  useEffect(() => {
    if (kept && kept.key !== listKey) write(storageKey, { key: listKey, ids: [], query: null });
  }, [kept, listKey, storageKey]);
  const selected = useMemo(() => new Set(mine?.ids ?? []), [mine]);
  const querySelection = mine?.query ?? null;

  // Each update reads what is kept now, so two in a row build on each other.
  const current = useCallback((): Kept => {
    const now = parseKept(read(storageKey));
    return now && now.key === listKey ? now : { key: listKey, ids: [], query: null };
  }, [storageKey, listKey]);

  const setSelected = useCallback(
    (update: Update<Set<string>>) => {
      const now = current();
      const next = typeof update === "function" ? update(new Set(now.ids)) : update;
      write(storageKey, { ...now, ids: [...next] });
    },
    [current, storageKey],
  );

  const setQuerySelection = useCallback(
    (update: Update<QuerySelection | null>) => {
      const now = current();
      const next = typeof update === "function" ? update(now.query) : update;
      write(storageKey, { ...now, query: next });
    },
    [current, storageKey],
  );

  return { selected, setSelected, querySelection, setQuerySelection };
}
