import { addDays, easternDate, easternInstant, easternParts, formatEasternMoment } from "./time";

/**
 * Reschedule an open task or follow-up step (unit 3.21; done rules
 * `docs/done/reschedule-step.md` 1 to 3). Pure and safe in the browser: the
 * Reschedule form checks with these first, and the server
 * (src/server/tasks.ts `rescheduleTask`) checks again, which is the check
 * that counts.
 *
 * The day and time a person picks are US Eastern wall-clock time, wherever
 * they are (done rule eastern-times.md 2: "a rescheduled step is read in
 * that person's time zone", which since the second walkthrough is Eastern
 * for everyone), never the browser's or the server's zone.
 */

/** What the Reschedule form sends: the day ("YYYY-MM-DD") and the time ("HH:MM", 24-hour), both Eastern. */
export interface RescheduleInput {
  date: string;
  time: string;
}

export type RescheduleField = "date" | "time";

export type ParsedReschedule = { ok: true; dueAt: Date } | { ok: false; field: RescheduleField | null; error: string };

/** A step can be moved up to this far ahead (a mistyped year is refused rather than saved). */
export const RESCHEDULE_MAX_DAYS = 366;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^(\d{2}):(\d{2})(?::\d{2})?$/;

/**
 * Reads the picked day and time as US Eastern. Refused: anything that isn't
 * a real day and time, a time that has already passed (the step would be
 * overdue the moment it was saved), or more than a year ahead.
 */
export function parseRescheduleInput(input: unknown, now: Date): ParsedReschedule {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, field: null, error: "Pick a day and a time." };
  const raw = input as Record<string, unknown>;
  const date = typeof raw.date === "string" ? raw.date.trim() : "";
  const time = typeof raw.time === "string" ? raw.time.trim() : "";
  if (!date) return { ok: false, field: "date", error: "Pick the day it is due." };
  const d = DATE_PATTERN.exec(date);
  const [y, m, day] = d ? [Number(d[1]), Number(d[2]), Number(d[3])] : [0, 0, 0];
  const check = new Date(Date.UTC(y, m - 1, day));
  if (!d || y < 2000 || check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== day) {
    return { ok: false, field: "date", error: "The day must be a real date, like 2027-01-05." };
  }
  if (!time) return { ok: false, field: "time", error: "Pick the time it is due (Eastern time, ET)." };
  const t = TIME_PATTERN.exec(time);
  if (!t || Number(t[1]) > 23 || Number(t[2]) > 59) {
    return { ok: false, field: "time", error: "The time must be a time of day in Eastern time (ET), like 14:30." };
  }
  const dueAt = easternInstant(date, Number(t[1]), Number(t[2]));
  if (dueAt.getTime() <= now.getTime()) {
    return { ok: false, field: "time", error: `That time has already passed (it is now ${formatEasternMoment(now)}). Pick a later one.` };
  }
  if (dueAt.getTime() > now.getTime() + RESCHEDULE_MAX_DAYS * 86_400_000) {
    return { ok: false, field: "date", error: "Pick a day within the next year." };
  }
  return { ok: true, dueAt };
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The form's starting values: the task's own due day and time in Eastern
 * while it is still ahead; for an overdue task, the same time of day
 * tomorrow (Eastern), so the form never opens on a time already passed.
 */
export function rescheduleStartValues(dueAt: Date | string, now: Date): RescheduleInput {
  const due = new Date(dueAt);
  const p = easternParts(due);
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  if (due.getTime() > now.getTime()) return { date: easternDate(due), time };
  return { date: addDays(easternDate(now), 1), time };
}

/** "No answer: Day 3 call moved from Jan 2, 2027, 3:00 PM ET to Jan 4, 2027, 11:00 AM ET": the timeline's line (who is the row's author). */
export function rescheduledLine(title: string, from: Date | string, to: Date | string): string {
  return `${title} moved from ${formatEasternMoment(from)} to ${formatEasternMoment(to)}`;
}
