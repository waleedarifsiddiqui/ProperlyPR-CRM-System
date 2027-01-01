import type { FollowUpTimes } from "./follow-up";
import type { LeadStatus } from "./status-values";
import { addDays, easternDate, easternInstant } from "./time";

/**
 * Unit 3.27 (done rules `docs/done/next-step-always.md` 1 to 4): every open
 * lead has a dated next step. Two outcomes start no follow-up track
 * (follow-up.md rule 1, unchanged), so the CRM gives the lead one default
 * task instead:
 *  - **Interested** (a yes; it stops the running track, follow-up.md rule 3):
 *    "Interested: next step", due the next business day at the default
 *    follow-up slot (Settings → Follow-up times, the first time).
 *  - **Not connected** (a gatekeeper): "Try again: reach the decision maker",
 *    due two business days on at the other default slot (the second time).
 *    A wrong number (JustCall's "Wrong / Bad Number", which also lands on Not
 *    connected) gets none: it goes to Review as before.
 * Both are Call back tasks for the lead's rep. Booking a meeting or logging
 * any outcome completes an open one (the same outcome logged again while its
 * task is open keeps it); Do not call, Trash and a change of rep treat it as
 * they treat a step. Closed for now and Nurture are unchanged (rule 3).
 *
 * Business days are Monday to Friday on the US Eastern calendar; nothing
 * else (no holidays). Pure and safe in the browser; the server half is
 * src/server/default-steps.ts.
 */

export const DEFAULT_STEP_KINDS = ["interested", "not_connected"] as const;
export type DefaultStepKind = (typeof DEFAULT_STEP_KINDS)[number];

export function isDefaultStepKind(value: unknown): value is DefaultStepKind {
  return typeof value === "string" && (DEFAULT_STEP_KINDS as readonly string[]).includes(value);
}

export interface DefaultStepDefinition {
  /** The task's title. */
  title: string;
  /** What to do, on the task. */
  note: string;
  /** Saved as a Call back task, so it is a call everywhere tasks are shown. */
  taskType: "call_back";
  /** How many business days after the day the outcome was logged it is due. */
  businessDays: number;
  /** Settings' default follow-up times: `first` (the default slot) or `second` (the other one). */
  slot: "first" | "second";
}

export const DEFAULT_STEPS: Record<DefaultStepKind, DefaultStepDefinition> = {
  interested: {
    title: "Interested: next step",
    note: "They said yes. Call to agree the next step and book the meeting. Booking the meeting, or logging this call's outcome, completes this task.",
    taskType: "call_back",
    businessDays: 1,
    slot: "first",
  },
  not_connected: {
    title: "Try again: reach the decision maker",
    note: "A gatekeeper answered. Call again and ask for the decision maker. Logging this call's outcome completes this task.",
    taskType: "call_back",
    businessDays: 2,
    slot: "second",
  },
};

/**
 * The default step an outcome sets, or null. `wrongNumber`: the outcome was
 * JustCall's wrong-number disposition (Not connected plus a Review item).
 */
export function defaultStepForOutcome(status: LeadStatus, { wrongNumber = false }: { wrongNumber?: boolean } = {}): DefaultStepKind | null {
  if (status === "interested") return "interested";
  if (status === "not_connected" && !wrongNumber) return "not_connected";
  return null;
}

/** Monday to Friday (a YYYY-MM-DD calendar date). */
export function isBusinessDay(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

/** The date `count` business days after `date` (YYYY-MM-DD): Friday + 1 is Monday, Thursday + 2 is Monday. */
export function addBusinessDays(date: string, count: number): string {
  let day = date;
  let left = Math.max(0, Math.floor(count));
  while (left > 0) {
    day = addDays(day, 1);
    if (isBusinessDay(day)) left--;
  }
  return day;
}

/**
 * When a default step set by an outcome logged at `at` is due: its business
 * day, counted from the US Eastern day of `at`, at its default time of day
 * (Eastern). Never in the past (an outcome logged late, e.g. a JustCall
 * disposition set days after the call, makes it due now).
 */
export function defaultStepDueAt(kind: DefaultStepKind, at: Date, times: FollowUpTimes, now: Date = new Date()): Date {
  const step = DEFAULT_STEPS[kind];
  const day = addBusinessDays(easternDate(at), step.businessDays);
  const minutes = step.slot === "first" ? times.firstSlotMinutes : times.secondSlotMinutes;
  const due = easternInstant(day, Math.floor(minutes / 60), minutes % 60);
  return due.getTime() < now.getTime() ? now : due;
}

/** `tasks.cancelReason` when the lead was moved to Trash (a default step is cancelled, as a step is). */
export const CANCEL_REASON_TRASHED = "lead_trashed";
