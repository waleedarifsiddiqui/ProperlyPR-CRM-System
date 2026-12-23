"use client";

import { useSyncExternalStore } from "react";

/*
 * The browser's clock and time zone for client components. Both exist only in
 * the browser: on the server and while React hydrates, these hooks give null
 * (useSyncExternalStore's server snapshot), so the first render matches the
 * server's HTML, and the real values arrive on the next render.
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

let browserZone: string | null = null;

/** The browser's IANA zone ("Asia/Karachi"), read once; "UTC" if the browser doesn't say. */
function viewerZoneSnapshot(): string {
  if (browserZone === null) {
    let zone: string | undefined;
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      zone = undefined;
    }
    let valid = false;
    if (zone) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        valid = true;
      } catch {
        valid = false;
      }
    }
    browserZone = valid && zone ? zone : "UTC";
  }
  return browserZone;
}

function subscribeNothing() {
  return () => {};
}

/**
 * The viewer's time zone: the browser's, never stored (done rule lead-time 3).
 * Null on the server and while hydrating.
 */
export function useViewerZone(): string | null {
  return useSyncExternalStore(subscribeNothing, viewerZoneSnapshot, () => null);
}
