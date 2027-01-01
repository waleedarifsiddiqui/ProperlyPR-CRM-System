import { daysBetween, easternDate, formatEasternTime, formatShortDate, formatWeekdayIn, EASTERN } from "./time";

/**
 * Unit 3.26 (done rule sales-small-fixes.md 3, "the toast says what happened
 * and what is next"): the lead's next follow-up step after an outcome, for the
 * toast's "No answer logged. Next: Day 3 call, Fri 3 PM ET" and its "Open
 * step". The server reads it after the change (src/server/next-step.ts); this
 * file only words it. Pure and safe in the browser. Times are US Eastern
 * (unit 3.15), never the device's zone.
 */

/** The open step of the lead's running track, as the toast needs it. */
export interface NextStepView {
  taskId: string;
  /** The step's name: "Day 3 call, new time of day". */
  name: string;
  /** ISO instant it is due. */
  dueAt: string;
}

/** "3 PM" or "3:30 PM": the Eastern time, without ":00". */
function shortTime(instant: Date): string {
  // Intl may put a narrow no-break space before AM/PM; `\s` matches it too.
  return formatEasternTime(instant).replace(/:00(?=\s)/, "");
}

/**
 * When the next step is due, in Eastern: "now" (due already, or within a
 * minute), "today 3 PM ET", "Fri 3 PM ET" (within the coming week), else
 * "Jan 12, 3 PM ET".
 */
export function describeNextStepWhen(dueAt: string, now: Date): string {
  const due = new Date(dueAt);
  if (due.getTime() - now.getTime() <= 60_000) return "now";
  const days = daysBetween(easternDate(now), easternDate(due));
  const time = `${shortTime(due)} ET`;
  if (days === 0) return `today ${time}`;
  if (days < 7) return `${formatWeekdayIn(due, EASTERN)} ${time}`;
  return `${formatShortDate(easternDate(due))}, ${time}`;
}

/** "Next: Day 3 call, new time of day, Fri 3 PM ET." */
export function nextStepSentence(next: NextStepView, now: Date): string {
  const when = describeNextStepWhen(next.dueAt, now);
  return `Next: ${next.name}, ${when === "now" ? "due now" : when}.`;
}
