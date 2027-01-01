"use client";

import { useSyncExternalStore } from "react";

/*
 * The browser's clock for client components. It exists only in the browser:
 * on the server and while React hydrates, the hook gives null
 * (useSyncExternalStore's server snapshot), so the first render matches the
 * server's HTML, and the real value arrives on the next render.
 *
 * The browser's time zone is never read (unit 3.15, done rules
 * `docs/done/eastern-times.md`): every time is shown in US Eastern, and the
 * device's zone never changes what is shown or what a list contains.
 */

function subscribeClock(callback: () => void) {
  const timer = setInterval(callback, 15_000);
  return () => clearInterval(timer);
}
function clockSnapshot() {
  return Math.floor(Date.now() / 15_000) * 15_000;
}

/** A clock that ticks every 15 seconds; null on the server (no hydration mismatch). */
export function useNow(): number | null {
  const now = useSyncExternalStore(subscribeClock, clockSnapshot, () => 0);
  return now === 0 ? null : now;
}
