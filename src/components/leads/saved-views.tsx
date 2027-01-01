"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

/**
 * Saved views: named filter sets for a list, stored per user in this
 * browser's localStorage (key `ppcrm:views:<user id>:<path>`). They hold only
 * the list's URL parameters, never lead data. Chosen over a database table for
 * this unit because views are personal shortcuts; a shared "team views"
 * feature would move them to the database (docs/architecture.md).
 */

export interface SavedView {
  id: string;
  name: string;
  /** The list's query string, without "?". */
  params: string;
}

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = () => listener();
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function read(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "[]";
  } catch {
    return "[]";
  }
}

/**
 * Stored views as a list, keeping only well-formed entries. Anything else in
 * storage (edited by hand, an older format) reads as no views, never a crash.
 */
export function parseViews(raw: string): SavedView[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (v): v is SavedView =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as SavedView).id === "string" &&
      typeof (v as SavedView).name === "string" &&
      typeof (v as SavedView).params === "string",
  );
}

function write(key: string, views: SavedView[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(views));
  } catch {
    // Storage blocked: the view isn't kept.
  }
  for (const listener of [...listeners]) listener();
}

export function SavedViews({ userId, basePath, params }: { userId: string; basePath: string; params: string }) {
  const key = `ppcrm:views:${userId}:${basePath}`;
  const raw = useSyncExternalStore(subscribe, () => read(key), () => "[]");
  const views = parseViews(raw);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    write(key, [...views.filter((v) => v.name !== trimmed), { id: crypto.randomUUID(), name: trimmed, params }]);
    setName("");
  };

  return (
    <div ref={rootRef} className="sm:relative" data-tour="list-saved-views">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex min-h-10 items-center gap-1.5 rounded-chip border border-ruling bg-sheet px-3 text-sm hover:border-copy"
      >
        Saved views{views.length ? ` (${views.length})` : ""}
      </button>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label="Saved views"
          className="fixed inset-x-3 bottom-3 z-[41] animate-rise rounded-panel border border-ruling bg-sheet p-3 shadow-[0_16px_40px_rgb(18_21_49/0.25)] sm:absolute sm:inset-x-auto sm:right-0 sm:bottom-auto sm:mt-1 sm:w-72"
        >
          {views.length === 0 ? (
            <p className="text-sm text-copy">No saved views yet. Set the filters you use often, then save them here.</p>
          ) : (
            <ul className="-mx-1">
              {views.map((view) => (
                <li key={view.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      router.replace(view.params ? `${basePath}?${view.params}` : basePath, { scroll: false });
                    }}
                    className="min-h-10 min-w-0 flex-1 truncate rounded-chip px-2 text-left text-[0.9375rem] font-semibold hover:bg-wash"
                  >
                    {view.name}
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete the saved view ${view.name}`}
                    onClick={() => write(key, views.filter((v) => v.id !== view.id))}
                    className="inline-flex size-10 items-center justify-center rounded-chip text-copy hover:bg-wash hover:text-stop"
                  >
                    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={save} className="mt-3 border-t border-ruling pt-3">
            <label htmlFor={`${panelId}-name`} className="text-sm font-semibold">
              Save the current filters as
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id={`${panelId}-name`}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={40}
                placeholder="e.g. My overdue calls"
                className="min-h-10 min-w-0 flex-1 rounded-chip border border-ruling bg-sheet px-2 text-base placeholder:text-copy"
              />
              <button type="submit" className="min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet">
                Save view
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
