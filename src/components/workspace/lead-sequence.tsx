"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

/**
 * Run 4, R10 (done rules second-walkthrough-runs.md R10, slide-over.md 3):
 * the leads of the list on screen, in the order shown (its current filter,
 * search and sort, as the rows are drawn), so the slide-over's Previous and
 * Next follow the list without closing, and an outcome that takes the open
 * lead out of the list moves the panel to the next lead that is still there.
 *
 * A list registers its rows with `useRegisterLeadSequence`; the last one
 * registered wins, and it is cleared when that list leaves the page. The
 * slide-over host reads it with `useLeadSequence`. Rows carry
 * `data-lead-row="<lead id>"` so the host can keep the open lead's row in
 * view behind the panel.
 */

interface SequenceStore {
  ids: readonly string[] | null;
  set: (owner: symbol, ids: readonly string[] | null) => void;
}

const SequenceContext = createContext<SequenceStore | null>(null);

export function LeadSequenceProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<{ owner: symbol | null; ids: readonly string[] | null }>({ owner: null, ids: null });
  const set = useCallback((owner: symbol, ids: readonly string[] | null) => {
    setState((current) => {
      if (ids === null) return current.owner === owner ? { owner: null, ids: null } : current;
      if (current.owner === owner && sameIds(current.ids, ids)) return current;
      return { owner, ids };
    });
  }, []);
  const value = useMemo(() => ({ ids: state.ids, set }), [state.ids, set]);
  return <SequenceContext.Provider value={value}>{children}</SequenceContext.Provider>;
}

function sameIds(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((id, i) => id === b[i]);
}

/** A list's rows, in the order shown, for the slide-over's Previous and Next. */
export function useRegisterLeadSequence(ids: readonly string[]) {
  const store = useContext(SequenceContext);
  const owner = useRef<symbol>(Symbol("lead-list"));
  const key = ids.join(",");
  const set = store?.set;
  useEffect(() => {
    if (!set) return;
    set(owner.current, key ? key.split(",") : []);
  }, [set, key]);
  useEffect(() => {
    if (!set) return;
    const me = owner.current;
    return () => set(me, null);
  }, [set]);
}

/** The registered list's lead ids, or null when no list is on the page. */
export function useLeadSequence(): readonly string[] | null {
  return useContext(SequenceContext)?.ids ?? null;
}
