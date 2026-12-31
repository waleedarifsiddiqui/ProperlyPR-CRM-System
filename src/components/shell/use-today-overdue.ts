"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkChanges } from "@/components/workspace/live";

/** How often the count is asked for again with no change heard (a time passing makes a row overdue). */
const REFRESH_MS = 60_000;
/** Changes often come in bursts (a status change, its follow-up step, the task): one request for them. */
const SETTLE_MS = 800;

/**
 * Run 4, R09 (done rule today-sections.md 2): the overdue count on the
 * sidebar's Today entry, live. Read from GET /api/today/overdue (the same
 * `todayWork` as the Today page), when the sidebar mounts, after any lead or
 * task change this tab hears about, when the tab comes back into view and
 * once a minute. Null until the first answer (and when signed out), so the
 * server HTML and the hydrating render match and no badge flashes.
 */
export function useTodayOverdue(): number | null {
  const [count, setCount] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const mine = ++request.current;
    try {
      const response = await fetch("/api/today/overdue", { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as { overdue?: unknown };
      // An older answer arriving after a newer one is dropped.
      if (mine === request.current && typeof body.overdue === "number") setCount(body.overdue);
    } catch {
      // Offline: keep the last count; the next change or minute asks again.
    }
  }, []);

  const soon = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void load();
    }, SETTLE_MS);
  }, [load]);

  useWorkChanges(soon);

  useEffect(() => {
    // The first answer: setCount runs after the fetch resolves, not during the effect.
    const first = setTimeout(() => void load(), 0);
    const every = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") soon();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(every);
      document.removeEventListener("visibilitychange", onVisible);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, soon]);

  return count;
}
