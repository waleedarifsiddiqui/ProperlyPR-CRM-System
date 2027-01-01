"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { chunk } from "@/lib/bulk-selection";

/**
 * Runs a bulk action over a big selection in batches from this tab (unit
 * 3.17, done rule select-all.md 3): one `POST /api/leads/bulk` request per
 * batch (`bulkRequest`), one after the other, so no request runs longer than
 * one batch takes; plain requests, not Server Actions, so the tab's paging and
 * links aren't queued behind them and the page stays usable meanwhile. The
 * progress (what, how many done, of how many) is state for the bulk bar; Stop
 * ends the run after the batch in flight. While a run is going, leaving or
 * reloading the page asks first.
 *
 * `work` gets each batch and returns null to go on, or `{ stop, reached }` to
 * end the run: `stop` says why, `reached` whether this batch itself was done
 * (a provider that stopped part way through still answered for its batch).
 */

export interface BulkRunProgress {
  label: string;
  done: number;
  total: number;
  stopping: boolean;
}

export type BatchOutcome = null | { stop: string; reached: boolean };

export interface BulkRunEnd {
  /** How many of the items a batch was done for. */
  reached: number;
  /** Why the run ended early, or null when every batch ran. */
  stoppedBy: string | null;
}

export const STOPPED_BY_PERSON = "you pressed Stop.";
const CONNECTION_LOST = "the connection to the CRM failed. Check it and select the rest again.";

export function useBulkRun() {
  const [progress, setProgress] = useState<BulkRunProgress | null>(null);
  const stopRef = useRef(false);
  const runningRef = useRef(false);
  const running = progress !== null;

  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers show the prompt only when returnValue is set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const run = useCallback(
    async <T,>(label: string, items: readonly T[], size: number, work: (batch: T[]) => Promise<BatchOutcome>): Promise<BulkRunEnd> => {
      if (runningRef.current) return { reached: 0, stoppedBy: "another bulk action is still running." };
      runningRef.current = true;
      stopRef.current = false;
      setProgress({ label, done: 0, total: items.length, stopping: false });
      let reached = 0;
      let stoppedBy: string | null = null;
      try {
        for (const batch of chunk(items, size)) {
          if (stopRef.current) {
            stoppedBy = STOPPED_BY_PERSON;
            break;
          }
          const outcome = await work(batch);
          if (!outcome || outcome.reached) reached += batch.length;
          setProgress((p) => (p ? { ...p, done: reached } : p));
          if (outcome) {
            stoppedBy = outcome.stop;
            break;
          }
        }
      } catch (error) {
        console.error("A bulk batch failed", error);
        stoppedBy = CONNECTION_LOST;
      } finally {
        runningRef.current = false;
        setProgress(null);
      }
      return { reached, stoppedBy };
    },
    [],
  );

  const stop = useCallback(() => {
    stopRef.current = true;
    setProgress((p) => (p ? { ...p, stopping: true } : p));
  }, []);

  return { progress, run, stop };
}
