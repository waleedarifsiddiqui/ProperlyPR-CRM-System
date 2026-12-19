"use client";

import { useEffect } from "react";

const EVERY_MS = 4000;

const TARGET: Record<string, string> = {
  allow: "/today",
  "end-session": "/auth/end-session",
  "sign-in": "/sign-in",
};

/**
 * On the "Waiting for approval" page: asks the server every few seconds
 * (while the tab is visible) whether an admin has approved this person, and
 * moves on to Today as soon as they have, with no "Check again" needed.
 * A pending person has no live stream (/api/events is for approved users),
 * so this is a small poll of GET /api/account/status instead.
 */
export function ApprovalWatcher() {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const check = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        try {
          const response = await fetch("/api/account/status", { cache: "no-store" });
          const { access } = (await response.json()) as { access?: string };
          const target = access ? TARGET[access] : undefined;
          if (target && !stopped) {
            window.location.assign(target);
            return;
          }
        } catch {
          // Offline for a moment; try again on the next tick.
        }
      }
      timer = setTimeout(check, EVERY_MS);
    };

    timer = setTimeout(check, EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      if (timer) clearTimeout(timer);
      void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return (
    <p className="mt-4 text-sm text-copy" role="status">
      This page moves on by itself as soon as an admin approves you.
    </p>
  );
}
