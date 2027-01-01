"use client";

import { useSyncExternalStore } from "react";
import { describeAgo, formatEasternTime } from "@/lib/time";
import { useNow } from "@/components/time/use-now";
import { useConnection } from "@/components/workspace/live";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { HelpButton } from "@/components/help/help-button";
import { NotificationBell } from "./notification-bell";

// The clock moved to src/components/time/use-now.ts (unit 3.0), shared with the lead's clocks.
export { useNow };

/** The current time in US Eastern, for a team that works on Eastern time. */
export function EasternClock() {
  const now = useNow();
  return (
    <p className="shrink-0 text-sm tabular-nums" aria-label={now ? `Eastern time ${formatEasternTime(new Date(now))}` : "Eastern time"}>
      <span className="font-semibold">{now ? formatEasternTime(new Date(now)) : "--:--"}</span>{" "}
      <span className="text-copy">ET</span>
    </p>
  );
}

/**
 * Whether live updates are flowing, and when a teammate last changed
 * something: "Live", "Updated just now", "Reconnecting". Calm on purpose.
 */
export function LiveSignal() {
  const { state, lastRemoteAt } = useConnection();
  const now = useNow();

  let text = "Connecting";
  // The clock ticks every 15 s; never let "now" fall behind the last update.
  const current = Math.max(now ?? 0, lastRemoteAt ?? 0);
  if (state === "live") text = lastRemoteAt ? `Updated ${describeAgo(new Date(lastRemoteAt), new Date(current))}` : "Live";
  if (state === "offline") text = "Reconnecting";
  const recent = lastRemoteAt !== null && current - lastRemoteAt < 60_000;

  return (
    <p
      role="status"
      data-live-state={state}
      className="inline-flex shrink-0 items-center gap-1.5 text-sm text-copy"
      title="Changes from the team appear here without a refresh."
    >
      <span
        aria-hidden="true"
        className={[
          "size-2 rounded-full",
          state === "live" ? "bg-slip" : "bg-ruling",
          state === "live" && recent ? "animate-pulse-dot" : "",
        ].join(" ")}
      />
      <span>{text}</span>
    </p>
  );
}

const noSubscribe = () => () => {};

/**
 * False in the server HTML and while React hydrates it, true after. Until the
 * shell is hydrated, Search has no click handler and Ctrl/âŒ˜ K no listener: a
 * tap in that window would be lost without a word. So the Search buttons are
 * unavailable until then (as the board's column select is, unit 1.6), and
 * once they are available the shortcuts work too: both come with the same
 * hydration of the workspace shell.
 */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/** Opens the command palette. Wide: a search field look-alike; phone: an icon button. */
export function SearchButton({ compact = false }: { compact?: boolean }) {
  const { openPalette } = useWorkspace();
  const hydrated = useHydrated();
  if (compact) {
    return (
      <button
        type="button"
        onClick={openPalette}
        disabled={!hydrated}
        aria-label="Search"
        data-tour="search"
        className="inline-flex size-11 items-center justify-center rounded-chip border border-ruling bg-sheet hover:bg-wash disabled:opacity-60"
      >
        <SearchIcon />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={openPalette}
      disabled={!hydrated}
      aria-keyshortcuts="Control+K Meta+K /"
      data-tour="search"
      className="flex min-h-10 w-full max-w-sm items-center gap-2 rounded-chip border border-ruling bg-sheet px-3 text-left text-sm text-copy hover:border-copy disabled:opacity-60"
    >
      <SearchIcon />
      <span className="flex-1">Search or jump to</span>
      <kbd className="rounded-chip border border-ruling bg-pad px-1.5 text-xs font-semibold text-carbon">Ctrl K</kbd>
    </button>
  );
}

function SearchIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="8.5" cy="8.5" r="5.5" />
      <path d="M13 13l4 4" />
    </svg>
  );
}

/** Desktop top bar: search, live signal, the Eastern clock, Help for this screen and the notification bell. */
export function DesktopTopBar() {
  const { openShortcuts } = useWorkspace();
  return (
    <div className="sticky top-0 z-20 hidden items-center gap-4 border-b border-ruling bg-pad/95 px-6 py-2 backdrop-blur lg:flex">
      <SearchButton />
      <div className="ml-auto flex items-center gap-5">
        <LiveSignal />
        <button
          type="button"
          onClick={openShortcuts}
          className="min-h-10 rounded-chip px-2 text-sm text-copy hover:bg-wash hover:text-carbon"
        >
          Shortcuts
        </button>
        <EasternClock />
        {/* Unit 3.34 (help-for-this-page.md 1): Help for this screen, next to the bell. */}
        <div className="flex items-center gap-2">
          <HelpButton />
          {/* Unit 3.1b: the notification bell (tasks due, overdue and new). */}
          <NotificationBell />
        </div>
      </div>
    </div>
  );
}
