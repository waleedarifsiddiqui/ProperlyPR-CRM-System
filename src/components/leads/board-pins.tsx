"use client";

import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { resetBoardPinsAction, saveBoardPinsAction } from "@/app/actions/board";
import { BOARD_STATUSES, DEFAULT_PINNED, isDefaultPins, setPinned, splitBoard } from "@/lib/board-layout";
import { STATUS_META } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { useToast } from "@/components/workspace/toasts";
import { StatusLamp } from "./status";

/**
 * The person's board pins in the browser (unit 1.2c, docs/done/board-layout.md
 * rule 5). The page reads them on the server (`getMyBoardPins`), so the first
 * HTML already has the right columns; the Columns control in the filter bar
 * and the board share them through this context. A change shows at once and
 * is saved to the person's own row; a refusal puts the old pins back with a
 * message.
 */

interface BoardPinsValue {
  pins: LeadStatus[];
  setStatusPinned: (status: LeadStatus, pinned: boolean) => void;
  resetPins: () => void;
}

const BoardPinsContext = createContext<BoardPinsValue | null>(null);

const same = (a: readonly LeadStatus[], b: readonly LeadStatus[]) => a.length === b.length && a.every((s, i) => s === b[i]);

const noSubscribe = () => () => {};

/** False in the server HTML and while React hydrates it, true after (as in pipeline-board.tsx). */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

export function BoardPinsProvider({ initialPins, children }: { initialPins: LeadStatus[]; children: React.ReactNode }) {
  const [pins, setPins] = useState<LeadStatus[]>(initialPins);
  const toast = useToast();

  const commit = useCallback(
    (previous: LeadStatus[], next: LeadStatus[], save: () => Promise<{ ok: true; data: LeadStatus[] } | { ok: false; error: string }>) => {
      setPins(next);
      startTransition(async () => {
        let error: string | null;
        try {
          const result = await save();
          error = result.ok ? null : result.error;
        } catch {
          // The request itself failed (no connection): nothing was saved.
          error = "Your columns weren't saved. Check your connection and try again.";
        }
        if (error) {
          // Put the old pins back, unless another change has replaced these meanwhile.
          setPins((current) => (same(current, next) ? previous : current));
          toast({ message: error, tone: "error" });
        }
      });
    },
    [toast],
  );

  const setStatusPinned = useCallback(
    (status: LeadStatus, pinned: boolean) => {
      const next = setPinned(pins, status, pinned);
      if (same(next, pins)) return;
      commit(pins, next, () => saveBoardPinsAction(next));
    },
    [pins, commit],
  );

  const resetPins = useCallback(() => {
    if (isDefaultPins(pins)) return;
    commit(pins, [...DEFAULT_PINNED], () => resetBoardPinsAction());
  }, [pins, commit]);

  const value = useMemo(() => ({ pins, setStatusPinned, resetPins }), [pins, setStatusPinned, resetPins]);
  return <BoardPinsContext.Provider value={value}>{children}</BoardPinsContext.Provider>;
}

/** One stable value, so a board without a provider doesn't see "new" pins on every render. */
const NO_PROVIDER: BoardPinsValue = { pins: [...DEFAULT_PINNED], setStatusPinned: () => {}, resetPins: () => {} };

/** The pins, or the defaults where no provider is mounted (the board on its own in tests). */
export function useBoardPins(): BoardPinsValue {
  return useContext(BoardPinsContext) ?? NO_PROVIDER;
}

/**
 * "Columns" in the board's filter bar: pin or unpin any status, or reset to
 * the defaults. Only on computer-sized windows (`lg` and up): on a phone the
 * board is one status at a time and pins don't apply (rule 7). It always
 * shows the person's own pins, including any the board has folded into the
 * rail for width (unit 1.2d): folding never changes them.
 */
export function ColumnsMenu() {
  const { pins, setStatusPinned, resetPins } = useBoardPins();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const hydrated = useHydrated();
  const { pinned, parked } = splitBoard(pins);

  useEffect(() => {
    if (!open) return;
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
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pinnedSet = new Set(pinned);
  return (
    <div ref={rootRef} className="relative" data-columns-menu>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        // Like Search and the board's column select: unavailable until hydrated, so a click isn't lost.
        disabled={!hydrated}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex min-h-10 items-center gap-1.5 rounded-chip border border-dashed border-ruling px-3 text-sm text-copy hover:border-copy hover:text-carbon disabled:opacity-60"
      >
        <span>
          Columns: {pinned.length} pinned, {parked.length} parked
        </span>
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6">
          <path d="M3 4.5l3 3 3-3" />
        </svg>
      </button>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label="Columns"
          className="absolute right-0 z-41 mt-1 w-72 animate-rise rounded-panel border border-ruling bg-sheet p-2 shadow-[0_16px_40px_rgb(18_21_49/0.25)]"
        >
          <p className="px-2 pt-1 pb-2 text-sm text-copy">
            Ticked statuses get a full column. The rest wait in Parked, on the right of the board.
          </p>
          <ul>
            {BOARD_STATUSES.map((status) => (
              <li key={status}>
                <label className="flex min-h-10 cursor-pointer items-center gap-3 rounded-chip px-2 text-[0.9375rem] hover:bg-wash">
                  <input
                    type="checkbox"
                    checked={pinnedSet.has(status)}
                    onChange={(event) => setStatusPinned(status, event.target.checked)}
                    className="size-4 accent-carbon"
                  />
                  <StatusLamp status={status} />
                  <span className="min-w-0 flex-1">{STATUS_META[status].label}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex justify-between gap-2 border-t border-ruling px-1 pt-2">
            <button
              type="button"
              onClick={resetPins}
              disabled={isDefaultPins(pins)}
              className="min-h-10 rounded-chip px-2 text-sm text-copy hover:text-carbon disabled:cursor-default disabled:opacity-60 disabled:hover:text-copy"
            >
              Reset to default
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
