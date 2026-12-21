"use client";

import { Modal } from "./modal";

const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ["Ctrl", "K"], what: "Search (Cmd K on a Mac)" },
  { keys: ["/"], what: "Search" },
  { keys: ["g", "t"], what: "Go to Today" },
  { keys: ["g", "o"], what: "Go to Organizations" },
  { keys: ["g", "i"], what: "Go to Interested leads" },
  { keys: ["g", "b"], what: "Go to the pipeline board" },
  { keys: ["c"], what: "Call a number (the JustCall dock)" },
  { keys: ["e"], what: "Write an email" },
  { keys: ["?"], what: "Show these shortcuts" },
  { keys: ["Esc"], what: "Close a sheet or the search" },
];

/** The keyboard shortcuts, opened with "?". */
export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      label="Keyboard shortcuts"
      onClose={onClose}
      initialFocus="button"
      className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-panel bg-sheet p-0 text-carbon shadow-[0_24px_60px_rgb(18_21_49/0.35)]"
    >
      <div className="flex items-center justify-between gap-3 border-b border-ruling px-5 py-3">
        <h2 className="text-lg font-bold">Keyboard shortcuts</h2>
        <button
          type="button"
          onClick={(event) => event.currentTarget.closest("dialog")?.close()}
          className="min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
        >
          Close
        </button>
      </div>
      <dl className="divide-y divide-ruling px-5 py-2">
        {SHORTCUTS.map((s) => (
          <div key={s.what} className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-[0.9375rem]">{s.what}</dt>
            <dd className="flex shrink-0 gap-1">
              {s.keys.map((k, i) => (
                <kbd
                  key={i}
                  className="inline-flex min-w-7 items-center justify-center rounded-chip border border-ruling bg-pad px-1.5 py-0.5 text-sm font-semibold"
                >
                  {k}
                </kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      <p className="px-5 pb-4 text-sm text-copy">Letter shortcuts are off while you type in a field.</p>
    </Modal>
  );
}
