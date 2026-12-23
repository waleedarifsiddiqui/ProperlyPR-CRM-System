"use client";

import { useMemo } from "react";
import { leadZone, zoneLabel, type LeadZone } from "@/lib/lead-zone";
import { formatPkt } from "@/lib/tasks";
import { EASTERN, KARACHI, dateIn, formatDayIn, formatTimeIn, formatWeekdayIn } from "@/lib/time";
import { useNow, useViewerZone } from "./use-now";

/**
 * The lead's time next to the viewer's (unit 3.0, done rules
 * `docs/done/lead-time.md`). Shared, so any screen (and unit 3.1's task due
 * times) shows two zones the same way:
 *
 * - `LeadClocks`: the lead's current local time with its zone and place, and
 *   the viewer's current time with its zone, side by side, ticking.
 * - `TwoZoneTime`: one instant (an agreed time, a due time) in the lead's
 *   zone first, then the viewer's.
 *
 * The lead's zone comes from `leadZone` (address state, then area code; null
 * when neither says). The viewer's zone is the browser's (`useViewerZone`),
 * never stored. Both "now" and the viewer's zone are null on the server and
 * while hydrating, so the server's HTML and the first browser render match;
 * the viewer's half appears on the next render.
 */

type ZoneSource = { mailingAddress: string | null; phone: string | null };

/** The lead's zone, worked out again only when its address or phone changes. */
export function useLeadZone(lead: ZoneSource): LeadZone | null {
  const { mailingAddress, phone } = lead;
  return useMemo(() => leadZone({ mailingAddress, phone }), [mailingAddress, phone]);
}

const clockBox = "min-w-0 rounded-panel border border-ruling bg-sheet px-3 py-2";

/** "Lead's time 9:15 AM CT · Houston, TX" beside "Your time 8:15 PM PKT". */
export function LeadClocks({ lead, className = "" }: { lead: ZoneSource; className?: string }) {
  const zone = useLeadZone(lead);
  const viewer = useViewerZone();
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
      <p className={clockBox} data-clock="viewer" data-zone={viewer ?? ""}>
        <span className="block text-xs font-semibold text-copy">Your time</span>{" "}
        <span className="block text-lg leading-snug font-bold tabular-nums">
          <span data-clock-time>{at && viewer ? formatTimeIn(at, viewer) : "--:--"}</span>{" "}
          <span className="text-sm font-semibold text-copy">{at && viewer ? zoneLabel(viewer, at) : ""}</span>
        </span>{" "}
        <span className="block text-xs text-copy">
          {at && viewer ? `${formatWeekdayIn(at, viewer)} · ` : ""}from this device
        </span>
      </p>
    </div>
  );
}

/**
 * A task's due time (unit 3.1a, done rules tasks.md 7 and lead-time.md 5):
 * Pakistan time first, "Dec 24, 2026, 11:00 AM PKT", because tasks are
 * entered and shown in PKT, then the lead's own time in muted text, "Dec 23,
 * 2:00 AM ET for the lead" (its date only when it is another day than in
 * Pakistan). With no known lead zone the second line says so; nothing is
 * guessed. Pakistan is a fixed zone, so the server's HTML and the browser's
 * agree (no hydration placeholder).
 */
export function PktDueTime({
  instant,
  zone,
  className = "",
  pktClassName = "",
}: {
  instant: string;
  zone: LeadZone | null;
  className?: string;
  /** Extra classes for the PKT line (e.g. red for overdue). */
  pktClassName?: string;
}) {
  const pktDay = dateIn(instant, KARACHI);
  const pkt = formatPkt(instant);
  let forLead = "lead's time unknown";
  if (zone) {
    const otherDay = dateIn(instant, zone.zone) !== pktDay;
    forLead = `${otherDay ? `${formatDayIn(instant, zone.zone)}, ` : ""}${formatTimeIn(instant, zone.zone)} ${zone.label} for the lead`;
  }
  return (
    <span data-two-zone data-pkt-due className={`block ${className}`}>
      <span data-zone-time="pkt" className={`block ${pktClassName}`}>
        {pkt}
      </span>
      <span data-zone-time="lead" className="block text-sm font-normal text-copy">
        {forLead}
      </span>
    </span>
  );
}

/**
 * One instant in two zones, the lead's first. With no known lead zone the
 * first half is Eastern (how the CRM stores and enters times), labelled ET.
 *
 * - `row`: two lines for a record's detail row, "Dec 22, 1:30 PM CT lead's
 *   time" over "Your time Dec 22, 11:30 PM PKT".
 * - `cell`: the same two lines without the words, for table cells.
 * - `inline`: one line, "1:30 PM CT · your time 11:30 PM PKT".
 *
 * `withDate` adds the date to both halves; without it, the viewer's half
 * still gets its date when it falls on another day than the lead's.
 *
 * When the lead's zone is unknown, every variant says so in visible text
 * ("(lead's zone unknown)"), so an Eastern fallback never reads as the lead's
 * own zone. Until the browser's zone is known (server HTML, hydration) an
 * invisible stand-in of about the same size holds the viewer's half's place,
 * so the page doesn't shift when it appears.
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
  /** Extra classes for the lead's half (e.g. "font-semibold" for today). */
  leadClassName?: string;
  /** Shown before the lead's half on the same line (a table cell's "Agreed" on phones). */
  prefix?: React.ReactNode;
}) {
  const viewer = useViewerZone();
  const leadZoneId = zone?.zone ?? EASTERN;
  const leadDay = dateIn(instant, leadZoneId);
  const leadText = `${withDate ? `${formatDayIn(instant, leadZoneId)}, ` : ""}${formatTimeIn(instant, leadZoneId)} ${
    zone?.label ?? "ET"
  }`;

  let viewerText: string | null = null;
  let same = false;
  if (viewer) {
    const time = formatTimeIn(instant, viewer);
    const sameDay = dateIn(instant, viewer) === leadDay;
    same = sameDay && time === formatTimeIn(instant, leadZoneId);
    viewerText = `${withDate || !sameDay ? `${formatDayIn(instant, viewer)}, ` : ""}${time} ${zoneLabel(viewer, instant)}`;
  }
  const leadWords = zone ? "lead's time" : "(lead's zone unknown)";
  // "lead's time" is plain from the order on compact screens; "unknown" must always be seen.
  const wordsClass =
    zone && variant !== "row"
      ? "sr-only"
      : variant === "cell"
        ? "block text-xs text-copy md:whitespace-nowrap" // its own line, so the cell stays narrow
        : `text-copy ${variant === "row" ? "text-sm" : "text-xs"}`;
  const title = viewerText ? `${leadText} ${leadWords}. Your time ${viewerText}.` : undefined;
  // Holds the viewer's half's place before the browser's zone is known. Always with a date:
  // for a viewer far from the lead the real half often falls on another day and carries one.
  const standIn = `${formatDayIn(instant, leadZoneId)}, ${formatTimeIn(instant, leadZoneId)} ET`;

  if (variant === "inline") {
    return (
      <span data-two-zone title={title}>
        {prefix}
        <span data-zone-time="lead" className={leadClassName}>
          {leadText}
        </span>
        <span className={wordsClass}> {leadWords}</span>
        {viewerText ? (
          <span data-zone-time="viewer" className="font-normal text-copy">
            {same ? " · same as your time" : ` · your time ${viewerText}`}
          </span>
        ) : (
          <span aria-hidden="true" className="invisible">{` · your time ${standIn}`}</span>
        )}
      </span>
    );
  }

  return (
    <span data-two-zone title={title} className="block">
      <span className={variant === "cell" ? "block md:whitespace-nowrap" : "block"}>
        {prefix}
        <span data-zone-time="lead" className={leadClassName}>
          {leadText}
        </span>
        {variant === "cell" ? null : <span className={wordsClass}> {leadWords}</span>}
      </span>
      {variant === "cell" ? <span className={wordsClass}> {leadWords}</span> : null}
      {viewerText ? (
        <span data-zone-time="viewer" className={`block font-normal text-copy ${variant === "row" ? "text-sm" : "text-xs"}`}>
          {same ? "Same as your time" : `Your time ${viewerText}`}
        </span>
      ) : (
        <span aria-hidden="true" className={`invisible block ${variant === "row" ? "text-sm" : "text-xs"}`}>
          {`Your time ${standIn}`}
        </span>
      )}
    </span>
  );
}
