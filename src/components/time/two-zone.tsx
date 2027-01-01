"use client";

import { useMemo } from "react";
import { leadZone, type LeadZone } from "@/lib/lead-zone";
import { formatEastern } from "@/lib/tasks";
import { EASTERN, dateIn, formatDayIn, formatTimeIn, formatWeekdayIn } from "@/lib/time";
import { useNow } from "./use-now";

/**
 * Times on screen, US Eastern first, with the lead's own time beside them
 * (unit 3.0's shared display, `docs/done/lead-time.md`; since unit 3.15,
 * `docs/done/eastern-times.md` and the second walkthrough's shared rule:
 * every time shown to a rep is US Eastern, and the device's zone is never
 * used). Shared, so every screen shows a time the same way:
 *
 * - `LeadClocks`: the lead's current local time with its zone and place, and
 *   the current US Eastern time, side by side, ticking.
 * - `TwoZoneTime`: one instant (an agreed time, a meeting) in Eastern, then
 *   the lead's own time.
 * - `EasternDueTime`: a task's or step's due time with its year, in Eastern,
 *   then the lead's own time.
 *
 * The lead's zone comes from `leadZone` (address state, then area code; null
 * when neither says). Eastern and the lead's zone are fixed for an instant,
 * so the server's HTML and the browser's first render agree; only the
 * ticking clocks wait for the browser ("now" is null on the server and while
 * hydrating).
 */

type ZoneSource = { mailingAddress: string | null; phone: string | null };

/** The lead's zone, worked out again only when its address or phone changes. */
export function useLeadZone(lead: ZoneSource): LeadZone | null {
  const { mailingAddress, phone } = lead;
  return useMemo(() => leadZone({ mailingAddress, phone }), [mailingAddress, phone]);
}

/**
 * The lead's half of a time, after the Eastern one: "1:30 PM CT for the
 * lead" (with its date when `withDate`, or when it is another day than in
 * Eastern), "same time for the lead" when the lead is on Eastern time, or
 * "lead's time unknown" with no known zone (nothing is guessed). Exported
 * for rows that lay out their own Eastern time (Today's sections).
 */
export function leadHalfText(instant: string, zone: LeadZone | null, withDate: boolean): string {
  if (!zone) return "lead's time unknown";
  const time = formatTimeIn(instant, zone.zone);
  const otherDay = dateIn(instant, zone.zone) !== dateIn(instant, EASTERN);
  if (!otherDay && time === formatTimeIn(instant, EASTERN)) return "same time for the lead";
  return `${withDate || otherDay ? `${formatDayIn(instant, zone.zone)}, ` : ""}${time} ${zone.label} for the lead`;
}

const clockBox = "min-w-0 rounded-panel border border-ruling bg-sheet px-3 py-2";

/** "Lead's time 9:15 AM CT · Houston, TX" beside "US Eastern 10:15 AM ET". */
export function LeadClocks({ lead, className = "" }: { lead: ZoneSource; className?: string }) {
  const zone = useLeadZone(lead);
  const now = useNow();
  const at = now === null ? null : new Date(now);

  return (
    <div data-lead-clocks className={`grid grid-cols-2 gap-2 ${className}`}>
      <p className={clockBox} data-clock="lead" data-zone={zone?.zone ?? "unknown"}>
        <span className="block text-xs font-semibold text-copy">Lead&apos;s time</span>{" "}
        {zone ? (
          <>
            <span className="block text-lg leading-snug font-bold tabular-nums">
              <span data-clock-time>{at ? formatTimeIn(at, zone.zone) : "--:--"}</span>{" "}
              <span className="text-sm font-semibold text-copy">{zone.label}</span>
            </span>{" "}
            <span className="block text-xs break-words text-copy">
              {at ? `${formatWeekdayIn(at, zone.zone)} · ` : ""}
              <span data-clock-place>{zone.place}</span>
            </span>
          </>
        ) : (
          <>
            <span className="block text-lg leading-snug font-bold">unknown</span>{" "}
            <span className="block text-xs text-copy">No US state in the address and no known area code</span>
          </>
        )}
      </p>
      <p className={clockBox} data-clock="eastern" data-zone={EASTERN}>
        <span className="block text-xs font-semibold text-copy">US Eastern</span>{" "}
        <span className="block text-lg leading-snug font-bold tabular-nums">
          <span data-clock-time>{at ? formatTimeIn(at, EASTERN) : "--:--"}</span>{" "}
          <span className="text-sm font-semibold text-copy">ET</span>
        </span>{" "}
        <span className="block text-xs text-copy">{at ? `${formatWeekdayIn(at, EASTERN)} · ` : ""}the CRM&apos;s times</span>
      </p>
    </div>
  );
}

/**
 * A task's or step's due time: US Eastern first, "Dec 24, 2026, 11:00 AM
 * ET", then the lead's own time in muted text, "Dec 23, 10:00 PM PT for the
 * lead" (its date only when it is another day than in Eastern; "same time
 * for the lead" on Eastern time). With no known lead zone the second line
 * says so; nothing is guessed.
 */
export function EasternDueTime({
  instant,
  zone,
  className = "",
  timeClassName = "",
}: {
  instant: string;
  zone: LeadZone | null;
  className?: string;
  /** Extra classes for the Eastern line (e.g. red for overdue). */
  timeClassName?: string;
}) {
  return (
    <span data-two-zone data-due-time className={`block ${className}`}>
      <span data-zone-time="et" className={`block ${timeClassName}`}>
        {formatEastern(instant)}
      </span>
      <span data-zone-time="lead" className="block text-sm font-normal text-copy">
        {leadHalfText(instant, zone, false)}
      </span>
    </span>
  );
}

/**
 * One instant, US Eastern first ("2:30 PM ET"), then the lead's own time
 * ("1:30 PM CT for the lead", "same time for the lead", or "lead's time
 * unknown").
 *
 * - `row`: two lines for a record's detail row.
 * - `cell`: the same two lines, smaller, for table cells.
 * - `inline`: one line, "2:30 PM ET · 1:30 PM CT for the lead".
 *
 * `withDate` adds the date to both halves; without it, the lead's half still
 * gets its date when it falls on another day than in Eastern.
 */
export function TwoZoneTime({
  instant,
  zone,
  variant = "inline",
  withDate = false,
  leadClassName = "",
  prefix = null,
}: {
  instant: string;
  zone: LeadZone | null;
  variant?: "row" | "cell" | "inline";
  withDate?: boolean;
  /** Extra classes for the Eastern time, the main half (e.g. "font-semibold" for today). */
  leadClassName?: string;
  /** Shown before the Eastern time on the same line (a table cell's "Agreed" on phones). */
  prefix?: React.ReactNode;
}) {
  const easternDay = withDate ? formatDayIn(instant, EASTERN) : null;
  const easternTime = `${formatTimeIn(instant, EASTERN)} ET`;
  const easternText = `${easternDay ? `${easternDay}, ` : ""}${easternTime}`;
  const leadText = leadHalfText(instant, zone, withDate);

  if (variant === "inline") {
    return (
      <span data-two-zone>
        {prefix}
        <span data-zone-time="et" className={leadClassName}>
          {easternText}
        </span>
        <span data-zone-time="lead" className="font-normal text-copy">
          {` · ${leadText}`}
        </span>
      </span>
    );
  }

  return (
    <span data-two-zone className="block">
      <span className={variant === "cell" ? "block 2xl:whitespace-nowrap" : "block"}>
        {prefix}
        <span data-zone-time="et" className={leadClassName}>
          {/* Unit 3.32: in a table cell (from md) the Eastern line wraps only between the date and the time. */}
          {variant === "cell" && easternDay ? (
            <>
              <span className="md:whitespace-nowrap">{easternDay},</span>{" "}
              <span className="md:whitespace-nowrap">{easternTime}</span>
            </>
          ) : (
            easternText
          )}
        </span>
      </span>
      <span data-zone-time="lead" className={`block font-normal text-copy ${variant === "row" ? "text-sm" : "text-xs"}`}>
        {leadText}
      </span>
    </span>
  );
}
