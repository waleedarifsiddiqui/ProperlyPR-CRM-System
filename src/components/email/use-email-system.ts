"use client";

import { useSyncExternalStore } from "react";
import { deriveEmailBlock, type EmailBlock, type EmailBlockInput, type EmailSystem } from "@/lib/email-blockers";
import { useMailboxChanges } from "@/components/workspace/live";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): the sender, the calendar and
 * the viewer (`EmailSystem`, GET /api/email-system), read once per tab and
 * shared by every row that shows a blocked email, so they all say the same.
 * Read again when the shared mailbox is connected or disconnected (the live
 * stream's `mailbox.changed`), when the tab comes back into view, and once a
 * minute. Until the first answer it is null: the rows then show the lead's
 * own blockers (the permission, the stop, the address) and hold the send
 * back, and the sender or calendar line joins them a moment later. If it
 * can't be read at all, the rows stop waiting (the server decides at
 * dispatch) and it is tried again after 10 seconds.
 */

const REFRESH_MS = 60_000;

/** What the tab knows: the system once read; `failed` when the last read didn't answer and nothing was read before. */
type Known = { system: EmailSystem | null; failed: boolean };

/** After a failed read, try again this soon (while rows are on screen). */
const RETRY_MS = 10_000;

let current: Known = { system: null, failed: false };
let inFlight: Promise<void> | null = null;
let lastRead = 0;
let retry: number | null = null;
const listeners = new Set<() => void>();

function publish(next: Known) {
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  for (const listener of listeners) listener();
}

function load(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = fetch("/api/email-system", { cache: "no-store", credentials: "same-origin" })
    .then(async (response) => {
      if (!response.ok) throw new Error(`email-system ${response.status}`);
      lastRead = Date.now();
      publish({ system: (await response.json()) as EmailSystem, failed: false });
    })
    .catch(() => {
      // Offline or signed out: keep what we had. With nothing read yet, the rows stop waiting for it (the
      // server checks every send anyway) and we try again shortly.
      if (!current.system) publish({ system: null, failed: true });
      if (retry === null && listeners.size) {
        retry = window.setTimeout(() => {
          retry = null;
          if (listeners.size) void load();
        }, RETRY_MS);
      }
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

let stopWatching: (() => void) | null = null;

/** While any row is on screen: read again once a minute and when the tab comes back into view. */
function watch(): () => void {
  const again = () => {
    if (document.visibilityState === "visible") void load();
  };
  const timer = window.setInterval(again, REFRESH_MS);
  document.addEventListener("visibilitychange", again);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", again);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopWatching) stopWatching = watch();
  if (Date.now() - lastRead > REFRESH_MS) void load();
  return () => {
    listeners.delete(listener);
    if (!listeners.size && stopWatching) {
      stopWatching();
      stopWatching = null;
    }
  };
}

const NOTHING_YET: Known = { system: null, failed: false };
const getSnapshot = () => current;
const getServerSnapshot = () => NOTHING_YET;

function useKnown(): Known {
  const known = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  useMailboxChanges(() => void load());
  return known;
}

/** The shared `EmailSystem`, or null until it has been read. */
export function useEmailSystem(): EmailSystem | null {
  return useKnown().system;
}

/** `deriveEmailBlock` with the tab's `EmailSystem`: the one block every screen shows. */
export function useEmailBlock(input: Omit<EmailBlockInput, "system" | "systemUnavailable"> | null): EmailBlock | null {
  const { system, failed } = useKnown();
  return input ? deriveEmailBlock({ ...input, system, systemUnavailable: failed }) : null;
}
