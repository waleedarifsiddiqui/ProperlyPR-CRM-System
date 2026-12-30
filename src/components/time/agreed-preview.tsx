"use client";

import { zoneLabel, type LeadZone } from "@/lib/lead-zone";
import { EASTERN, easternInstant, formatDayIn, formatTimeIn } from "@/lib/time";
import { useViewerZone } from "./use-now";

/**
 * What the Eastern time being typed is for the lead (when their zone is known
 * and isn't Eastern) and for the viewer (when they aren't on Eastern time).
 * Nothing until the input holds a whole date and time. Used under the work
 * fields' Agreed time (unit 3.0) and "Change status with a note"'s agreed time
 * for Callback requested (unit 3.7a-1).
 */
export function AgreedPreview({ id, value, zone }: { id: string; value: string; zone: LeadZone | null }) {
  const viewer = useViewerZone();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  const instant = match ? easternInstant(match[1], Number(match[2]), Number(match[3])) : null;

  let forLead: string | null = null;
  let forViewer: string | null = null;
  if (instant && !Number.isNaN(instant.getTime())) {
    const at = (other: string) => `${formatDayIn(instant, other)}, ${formatTimeIn(instant, other)}`;
    const eastern = at(EASTERN);
    if (zone && at(zone.zone) !== eastern) forLead = `${at(zone.zone)} ${zone.label}`;
    if (viewer && at(viewer) !== eastern) forViewer = `${at(viewer)} ${zoneLabel(viewer, instant)}`;
  }

  return (
    <p id={id} aria-live="polite" data-agreed-preview className="mt-1 text-xs empty:hidden">
      {forLead ? (
        <span className="block" data-preview="lead">
          Lead&apos;s time <span className="font-semibold">{forLead}</span> ({zone?.place})
        </span>
      ) : null}
      {forViewer ? (
        <span className="block" data-preview="viewer">
          Your time <span className="font-semibold">{forViewer}</span>
        </span>
      ) : null}
    </p>
  );
}
