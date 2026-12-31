"use client";

import type { LeadZone } from "@/lib/lead-zone";
import { EASTERN, easternInstant, formatDayIn, formatTimeIn } from "@/lib/time";

/**
 * What the US Eastern time being typed is for the lead, when their zone is
 * known and isn't Eastern. The typed time itself is always Eastern (unit
 * 3.15, done rule eastern-times.md 2): nothing here reads the device's zone.
 * Nothing until the input holds a whole date and time. Used under the work
 * fields' Agreed time (unit 3.0) and "Change status with a note"'s agreed time
 * for Callback requested (unit 3.7a-1).
 */
export function AgreedPreview({ id, value, zone }: { id: string; value: string; zone: LeadZone | null }) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  const instant = match ? easternInstant(match[1], Number(match[2]), Number(match[3])) : null;

  let forLead: string | null = null;
  if (instant && !Number.isNaN(instant.getTime())) {
    const at = (other: string) => `${formatDayIn(instant, other)}, ${formatTimeIn(instant, other)}`;
    if (zone && at(zone.zone) !== at(EASTERN)) forLead = `${at(zone.zone)} ${zone.label}`;
  }

  return (
    <p id={id} aria-live="polite" data-agreed-preview className="mt-1 text-xs empty:hidden">
      {forLead ? (
        <span className="block" data-preview="lead">
          Lead&apos;s time <span className="font-semibold">{forLead}</span> ({zone?.place})
        </span>
      ) : null}
    </p>
  );
}
