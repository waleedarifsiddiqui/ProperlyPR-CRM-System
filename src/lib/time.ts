/**
 * US Eastern time helpers. The CRM stores instants in UTC and shows them in
 * America/New_York (docs/architecture.md, "Time"). Due dates are calendar
 * dates (YYYY-MM-DD) and are compared with "today" in Eastern time.
 *
 * Pure functions on Intl only, safe on the server and in the browser. The
 * only "now" they read (a default argument) comes from src/lib/clock.ts: the
 * real time, or the test clock on a dev or test server with the test routes
 * on (unit 8.5); in the browser always the browser's own clock.
 */

// Unit 8.5: "now" defaults read the Phase 8 test clock (src/lib/clock.ts; the real time outside tests).
import { now as clockNow } from "./clock";

export const EASTERN = "America/New_York";

const partsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export interface EasternParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock date and time in Eastern for an instant. */
export function easternParts(instant: Date): EasternParts {
  const parts: Record<string, string> = {};
  for (const part of partsFormatter.formatToParts(instant)) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The Eastern calendar date of an instant, as YYYY-MM-DD. */
export function easternDate(instant: Date = clockNow()): string {
  const p = easternParts(instant);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Minutes Eastern time is ahead of UTC at that instant (-300 in winter, -240 in summer). */
export function easternOffsetMinutes(instant: Date): number {
  const p = easternParts(instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The instant at which an Eastern wall-clock time happens, e.g.
 * easternInstant("2026-12-19", 9, 30) is 14:30 UTC. Handles daylight saving.
 */
export function easternInstant(date: string, hour = 0, minute = 0): Date {
  return zoneInstant(EASTERN, date, hour, minute);
}

/**
 * @deprecated Pakistan (UTC+5, no daylight saving). Unit 3.1a entered and
 * showed task due times in it; since unit 3.15 (done rules
 * `docs/done/eastern-times.md`) nothing is shown or read in PKT. Kept only so
 * the tests now out of date still compile.
 */
export const KARACHI = "Asia/Karachi";

const zonePartsFormatters = new Map<string, Intl.DateTimeFormat>([[EASTERN, partsFormatter]]);

/** The wall-clock date and time in any IANA zone for an instant. */
export function zoneParts(instant: Date, zone: string): EasternParts {
  let formatter = zonePartsFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    zonePartsFormatters.set(zone, formatter);
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** Minutes the zone is ahead of UTC at that instant (Eastern -300 or -240, Karachi 300). */
export function zoneOffsetMinutes(instant: Date, zone: string): number {
  const p = zoneParts(instant, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The instant at which a wall-clock time in `zone` happens, e.g.
 * zoneInstant("Asia/Karachi", "2026-12-24", 11, 0) is 06:00 UTC. Handles
 * daylight saving where the zone has it (`easternInstant` is this for
 * Eastern).
 */
export function zoneInstant(zone: string, date: string, hour = 0, minute = 0): Date {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  // Two passes settle the offset even on the day the clocks change.
  let instant = new Date(guess - zoneOffsetMinutes(new Date(guess), zone) * 60_000);
  instant = new Date(guess - zoneOffsetMinutes(instant, zone) * 60_000);
  return instant;
}

/** Midnight at the start of the Eastern day containing `instant`. */
export function startOfEasternDay(instant: Date = clockNow()): Date {
  return easternInstant(easternDate(instant));
}

/** Unit 3.2b: the next Eastern midnight after `instant` (the start of the next Eastern day; handles daylight saving). */
export function nextEasternMidnight(instant: Date): Date {
  return easternInstant(addDays(easternDate(instant), 1));
}

/** Adds whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD); negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

/*
 * Any IANA zone (unit 3.0, the lead's local time and the viewer's). The same
 * Intl formatting as the Eastern helpers, one cached formatter per zone and
 * kind. The Eastern time formatter below goes through it too.
 */

type ZonedKind = "time" | "day" | "weekday" | "date" | "zoneName";

const ZONED_OPTIONS: Record<ZonedKind, Intl.DateTimeFormatOptions> = {
  time: { hour: "numeric", minute: "2-digit" },
  day: { month: "short", day: "numeric" },
  weekday: { weekday: "short" },
  date: { year: "numeric", month: "2-digit", day: "2-digit" },
  zoneName: { hour: "numeric", timeZoneName: "short" },
};

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(zone: string, kind: ZonedKind): Intl.DateTimeFormat {
  const key = `${kind} ${zone}`;
  let formatter = zonedFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, ...ZONED_OPTIONS[kind] });
    zonedFormatters.set(key, formatter);
  }
  return formatter;
}

/** Whether Intl knows the zone (an IANA name such as "America/Chicago"). */
export function isValidTimeZone(zone: string): boolean {
  try {
    zonedFormatter(zone, "time");
    return true;
  } catch {
    return false;
  }
}

/** "9:30 AM" in the zone. */
export function formatTimeIn(instant: Date | string, zone: string): string {
  return zonedFormatter(zone, "time").format(new Date(instant));
}

/** "Dec 19" in the zone. */
export function formatDayIn(instant: Date | string, zone: string): string {
  return zonedFormatter(zone, "day").format(new Date(instant));
}

/** "Fri" in the zone. */
export function formatWeekdayIn(instant: Date | string, zone: string): string {
  return zonedFormatter(zone, "weekday").format(new Date(instant));
}

/** The calendar date in the zone, as YYYY-MM-DD. */
export function dateIn(instant: Date | string, zone: string): string {
  const parts: Record<string, string> = {};
  for (const part of zonedFormatter(zone, "date").formatToParts(new Date(instant))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Intl's short name for the zone at that instant: "EST", "CDT", "GMT+5". */
export function shortZoneName(instant: Date | string, zone: string): string {
  const part = zonedFormatter(zone, "zoneName")
    .formatToParts(new Date(instant))
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? zone;
}

/** "9:30 AM" in Eastern. */
export function formatEasternTime(instant: Date | string): string {
  return formatTimeIn(instant, EASTERN);
}

const dayFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  weekday: "long",
  month: "long",
  day: "numeric",
});

/** "Friday, December 19" in Eastern. */
export function formatEasternDay(instant: Date | string): string {
  return dayFormatter.format(new Date(instant));
}

const shortDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});

/** "Dec 19" for a YYYY-MM-DD date. */
export function formatShortDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return shortDateFormatter.format(new Date(Date.UTC(y, m - 1, d)));
}

const longDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** "Dec 19, 2026" for a YYYY-MM-DD date. */
export function formatLongDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return longDateFormatter.format(new Date(Date.UTC(y, m - 1, d)));
}

/**
 * How a due date reads relative to today: "Today", "Tomorrow", "Yesterday",
 * "3 days overdue", "In 4 days", or the date itself further out.
 */
export function describeDue(dueDate: string, today: string): string {
  const diff = daysBetween(today, dueDate);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  if (diff < 0) return `${-diff} days overdue`;
  if (diff < 7) return `In ${diff} days`;
  return formatShortDate(dueDate);
}

const momentFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: EASTERN,
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "Dec 19, 2026, 9:41 AM ET": an instant with its date, in Eastern. */
export function formatEasternMoment(instant: Date | string): string {
  return `${momentFormatter.format(new Date(instant))} ET`;
}

/** "YYYY-MM-DD HH:mm" in Eastern, the CSV "Agreed time (ET)" format. */
export function formatEasternCsv(instant: Date): string {
  const p = easternParts(instant);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "just now", "4 min ago", "2 h ago", or the Eastern time for older moments. */
export function describeAgo(instant: Date | string, now: Date = new Date()): string {
  const seconds = Math.round((now.getTime() - new Date(instant).getTime()) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 12) return `${hours} h ago`;
  return formatEasternTime(instant);
}
