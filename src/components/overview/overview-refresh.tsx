"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { OVERVIEW_REFRESH_MS } from "@/lib/overview";
import { formatEasternTime } from "@/lib/time";

/**
 * Unit 4.2 (reporting.md 5a, "live"): the Overview reads its numbers on the
 * server when it opens and again every minute while the tab is in view, and
 * when the tab comes back into view (`router.refresh()`: the server
 * components render again with fresh data; scroll and open disclosures stay).
 * No websockets. Shows when the numbers on screen were read, in US Eastern.
 */
export function OverviewRefresh({ readAt }: { readAt: string }) {
  const router = useRouter();
  useEffect(() => {
    const every = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, OVERVIEW_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(every);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);
  return (
    <span data-overview-read-at={readAt}>
      Numbers as of {formatEasternTime(readAt)} ET, read again every minute.
    </span>
  );
}
