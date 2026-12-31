import type { FollowUpTemplateKey } from "./email-templates";
import type { LeadStatus } from "./status-values";
import { addDays, easternDate, easternInstant, easternParts, formatLongDate, formatShortDate } from "./time";

/**
 * The follow-up system's rules (unit 3.7a-1; done rules
 * `docs/done/follow-up.md` 1 to 4, from the user's diagram
 * `docs/follow-up-system.png`). Pure and safe in the browser; the engine that
 * writes the tracks and their steps is src/server/follow-up.ts.
 *
 * A **track** is the sequence of dated steps the CRM sets after a call
 * outcome; each step is a task on the lead for the lead's rep, one open at a
 * time. Logging the open step's outcome (or completing it) creates the next.
 *
 * Track 1, after a cold call (rule 1):
 *  - No answer / Voicemail: Day 3 call, new time of day → Day 6 call, new time
 *    of day → Closed for now.
 *  - Callback requested: call at the agreed time → Day 3 call again → Day 6
 *    final call → Nurture.
 *  - Email requested: send the email within 15 min → Day 3 call back → email
 *    again right after, if that call is missed → Day 5 final call → Nurture.
 *  - Not interested: Nurture, first check-in after 90 days. Bad timing: the rep
 *    logs Nurture. Gatekeeper, Wrong number (Not connected), Requested more
 *    info and New start no track.
 * Nurture (rule 4): call and email after 30 days, after 60 days, then every 90
 * days, until they say yes or ask us to stop.
 *
 * Days (rule 2): Day 1 is the US Eastern calendar day the track starts; every
 * calendar day counts, Sundays included (user, 2026-12-30). A step is due at
 * the first default time of day admins set on Settings; a "new time of day"
 * step goes to whichever of the two default times is further from the call
 * before it.
 */

export const TRACK_KINDS = ["no_answer", "callback", "email", "nurture"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];
/** A nurture started by Not interested: first check-in after 90 days, then every 90 days. */
export type TrackVariant = "after_not_interested" | null;
export type TrackStatus = "active" | "finished" | "stopped" | "replaced";

/**
 * How a track is named in step titles, on the timeline and on the record's
 * Follow-up panel. Unit 3.7a-2: "Callback requested" (was "Callback"), so
 * every track that starts from a status carries that status's name.
 */
export const TRACK_LABELS: Record<TrackKind, string> = {
  no_answer: "No answer",
  callback: "Callback requested",
  email: "Email requested",
  nurture: "Nurture",
};

// --- Outcomes -------------------------------------------------------------------

/**
 * What a logged outcome means for the tracks:
 *  - `missed`: nobody answered (No answer, Voicemail);
 *  - `callback`, `email`: their tracks;
 *  - `nurture` (the rep logged Nurture: bad timing) and `not_interested`;
 *  - `stop`: "a yes stops everything else", or they asked us to stop, or the
 *    lead is closed (Meeting booked, Interested, Do not call, Closed for now,
 *    Missed meeting: its own track is unit 3.7c's);
 *  - `neutral`: no track starts and the current one carries on (New, Not
 *    connected, which a wrong number lands on, Requested more info).
 */
export type OutcomeClass = "missed" | "callback" | "email" | "nurture" | "not_interested" | "stop" | "neutral";

export function outcomeClass(status: LeadStatus): OutcomeClass {
  switch (status) {
    case "no_answer":
    case "voicemail":
      return "missed";
    case "callback_requested":
      return "callback";
    case "email_requested":
      return "email";
    case "nurture":
      return "nurture";
    case "not_interested":
      return "not_interested";
    case "interested":
    case "meeting_booked":
    case "do_not_call":
    case "closed_for_now":
    case "missed_meeting":
      return "stop";
    default:
      return "neutral";
  }
}

/**
 * A status that stops the lead's track whatever path sets it (rule 3): a
 * status change by hand with or without a note, the board, a bulk change,
 * JustCall or Instantly. Do not call and Trash stop it too (the engine checks
 * the flag and `deletedAt`).
 */
export const TRACK_STOP_STATUSES: ReadonlySet<LeadStatus> = new Set([
  "interested",
  "meeting_booked",
  "do_not_call",
  "closed_for_now",
  "missed_meeting",
]);

/** The statuses whose outcome, logged again with a note, means something for the track ("No answer (again)"). */
export const REPEATABLE_OUTCOMES: ReadonlySet<LeadStatus> = new Set([
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "not_interested",
  "nurture",
]);

// --- Steps ----------------------------------------------------------------------

/** When a step is due. */
export type StepTiming =
  /** At the time agreed with the lead (`leads.agreedTime`). */
  | { at: "agreed" }
  /** This many minutes after the step is set ("within 15 min"). */
  | { at: "soon"; minutes: number }
  /** As soon as it is set ("right after"). */
  | { at: "now" }
  /** On Day `day` (Day 1 = the track's first day), at a default time of day. */
  | { at: "day"; day: number; slot: "default" | "new" };

export type StepAction = "call" | "email" | "call_email";

/** The task type a step is saved as: calls are Call back, emails Send info, nurture check-ins Follow up. */
export type StepTaskType = "call_back" | "send_info" | "follow_up";

export interface TrackStep {
  kind: TrackKind;
  index: number;
  action: StepAction;
  timing: StepTiming;
  /** "Day 3 call, new time of day". */
  name: string;
  /** "No answer: Day 3 call, new time of day": the task's title (names the track and the step, rule 5). */
  title: string;
  /** What to do, on the task. */
  note: string;
  taskType: StepTaskType;
  /**
   * Unit 3.7a-2 (done rule 7): the email template this step's compose panel
   * opens with (`email_templates.key`), for steps that send an email (Email
   * requested's two emails, Nurture's call-and-email check-ins); null for calls.
   */
  templateKey: FollowUpTemplateKey | null;
}

const LOG_HINT = "Log the call's outcome (or set the JustCall disposition) and the CRM sets the next step.";

interface StepBase {
  action: StepAction;
  timing: StepTiming;
  name: string;
  note: string;
}

const TRACK_STEPS: Record<Exclude<TrackKind, "nurture">, readonly StepBase[]> = {
  no_answer: [
    {
      action: "call",
      timing: { at: "day", day: 3, slot: "new" },
      name: "Day 3 call, new time of day",
      note: `They didn't pick up on Day 1. Call at a different time of day. ${LOG_HINT}`,
    },
    {
      action: "call",
      timing: { at: "day", day: 6, slot: "new" },
      name: "Day 6 call, new time of day",
      note: `Last try: call at a different time of day again. If nobody answers, the lead moves to Closed for now. ${LOG_HINT}`,
    },
  ],
  callback: [
    {
      action: "call",
      timing: { at: "agreed" },
      name: "Call at the agreed time",
      note: `They asked us to call back. Call at the time you agreed. ${LOG_HINT}`,
    },
    {
      action: "call",
      timing: { at: "day", day: 3, slot: "default" },
      name: "Day 3 call again",
      note: `The callback didn't connect. Call again. ${LOG_HINT}`,
    },
    {
      action: "call",
      timing: { at: "day", day: 6, slot: "default" },
      name: "Day 6 final call",
      note: `Final call. If it doesn't connect, the lead moves to Nurture. ${LOG_HINT}`,
    },
  ],
  email: [
    {
      action: "email",
      timing: { at: "soon", minutes: 15 },
      name: "Send the email within 15 min",
      note: "They asked for an email. Use Email from template: it opens the email filled in from this step's template, to edit and send. Sending it from there completes this step; nothing is sent automatically.",
    },
    {
      action: "call",
      timing: { at: "day", day: 3, slot: "default" },
      name: "Day 3 call back",
      note: `Call to follow up on the email. ${LOG_HINT}`,
    },
    {
      action: "email",
      timing: { at: "now" },
      name: "Email again, right after the missed call",
      note: "The Day 3 call didn't connect. Email them again now. Use Email from template: sending it from there completes this step; nothing is sent automatically.",
    },
    {
      action: "call",
      timing: { at: "day", day: 5, slot: "default" },
      name: "Day 5 final call",
      note: `Final call. If it doesn't connect, the lead moves to Nurture. ${LOG_HINT}`,
    },
  ],
};

/**
 * The day (Day 1 = the first) of a nurture step: after 30 days, after 60
 * days, then every 90 days (Day 31, 61, 151, 241, …); after Not interested,
 * every 90 days from the start (Day 91, 181, …).
 */
export function nurtureDay(variant: TrackVariant, index: number): number {
  if (variant === "after_not_interested") return 90 * (index + 1) + 1;
  if (index === 0) return 31;
  if (index === 1) return 61;
  return 61 + 90 * (index - 1);
}

function nurtureStep(variant: TrackVariant, index: number): StepBase {
  const name =
    variant === "after_not_interested"
      ? index === 0
        ? "First check-in after 90 days"
        : "Call and email, every 90 days"
      : index === 0
        ? "Call and email after 30 days"
        : index === 1
          ? "Call and email after 60 days"
          : "Call and email, every 90 days";
  return {
    action: "call_email",
    timing: { at: "day", day: nurtureDay(variant, index), slot: "default" },
    name,
    note: "They talked to us but aren't ready. Call and email to check in (Email from template fills in the email). Log the call's outcome, send the email from this step, or complete it by hand; the next check-in follows. It goes on until they say yes or ask us to stop.",
  };
}

const TASK_TYPE_FOR: Record<StepAction, StepTaskType> = { call: "call_back", email: "send_info", call_email: "follow_up" };

/**
 * Unit 3.7a-2 (done rule 7): the template a step's email starts from. Email
 * requested: the first email, and the one after the missed Day 3 call.
 * Nurture: the 30-day and 60-day check-ins have their own; every 90-day one
 * (and the first check-in after Not interested, which is 90 days too) shares
 * the 90-day template. Calls have none.
 */
export function stepTemplateKey(kind: TrackKind, variant: TrackVariant, index: number, action: StepAction): FollowUpTemplateKey | null {
  if (action === "call") return null;
  if (kind === "email") return index === 0 ? "follow_up.email_requested.first" : "follow_up.email_requested.again";
  if (kind === "nurture") {
    const day = nurtureDay(variant, index);
    return day === 31 ? "follow_up.nurture.30" : day === 61 ? "follow_up.nurture.60" : "follow_up.nurture.90";
  }
  return null;
}

/** The track's step at `index`, or null after its last step (nurture never ends). */
export function trackStep(kind: TrackKind, variant: TrackVariant, index: number): TrackStep | null {
  if (!Number.isInteger(index) || index < 0) return null;
  const base = kind === "nurture" ? nurtureStep(variant, index) : (TRACK_STEPS[kind][index] ?? null);
  if (!base) return null;
  return {
    kind,
    index,
    ...base,
    title: `${TRACK_LABELS[kind]}: ${base.name}`,
    taskType: TASK_TYPE_FOR[base.action],
    templateKey: stepTemplateKey(kind, variant, index, base.action),
  };
}

/** How many steps a track has; null for nurture, which goes on until the lead says yes or asks us to stop. */
export function trackLength(kind: TrackKind): number | null {
  return kind === "nurture" ? null : TRACK_STEPS[kind].length;
}

/**
 * Unit 3.7a-2 (done rule 5): when a step is due, in words, for the record's
 * Follow-up panel ("Day 6, Jan 5"; "Right after, if the call before it isn't
 * answered"). `dayOne` is the track's Day 1 (US Eastern).
 */
export function stepWhenText(step: Pick<TrackStep, "timing">, dayOne: string): string {
  const { timing } = step;
  if (timing.at === "agreed") return "At the time agreed with them";
  if (timing.at === "soon") return `Within ${timing.minutes} minutes`;
  if (timing.at === "now") return "Right after the call before it, if that call isn't answered";
  return `Day ${timing.day}, ${formatShortDate(addDays(dayOne, timing.day - 1))}${timing.slot === "new" ? ", at a new time of day" : ""}`;
}

/** Unit 3.7a-2 (done rule 5): how the track ends, for the Follow-up panel. */
export function trackEndText(kind: TrackKind): string {
  if (kind === "no_answer") return "If the last call isn't answered either, the lead moves to Closed for now.";
  if (kind === "callback" || kind === "email") {
    return "If the last call doesn't connect, the lead moves to Nurture: call and email after 30 days, after 60 days, then every 90 days.";
  }
  return "Then every 90 days, until they say yes or ask us to stop.";
}

/** Where the lead goes when the track's last step is done (rule 3); null for nurture, which goes on. */
export function trackEndStatus(kind: TrackKind): LeadStatus | null {
  if (kind === "no_answer") return "closed_for_now";
  if (kind === "callback" || kind === "email") return "nurture";
  return null;
}

/** The track an outcome starts, or null (rule 1). */
export function trackForOutcome(status: LeadStatus): { kind: TrackKind; variant: TrackVariant } | null {
  switch (outcomeClass(status)) {
    case "missed":
      return { kind: "no_answer", variant: null };
    case "callback":
      return { kind: "callback", variant: null };
    case "email":
      return { kind: "email", variant: null };
    case "nurture":
      return { kind: "nurture", variant: null };
    case "not_interested":
      return { kind: "nurture", variant: "after_not_interested" };
    default:
      return null;
  }
}

// --- Times of day ---------------------------------------------------------------

/** The two default times of day, in minutes after midnight US Eastern (Settings, rule 2). */
export interface FollowUpTimes {
  firstSlotMinutes: number;
  secondSlotMinutes: number;
}

/**
 * Until an admin sets them: 11:00 AM and 3:00 PM Eastern (8 AM and noon on
 * the Pacific coast; 9 PM and 1 AM in Karachi in winter).
 */
export const DEFAULT_FOLLOW_UP_TIMES: FollowUpTimes = Object.freeze({ firstSlotMinutes: 11 * 60, secondSlotMinutes: 15 * 60 });

/** The two times must be at least this far apart, so a "new time of day" is one. */
export const MIN_SLOT_GAP_MINUTES = 60;

/** Minutes after midnight on the Eastern clock at an instant. */
export function easternMinuteOfDay(instant: Date): number {
  const p = easternParts(instant);
  return p.hour * 60 + p.minute;
}

/**
 * The time of day a step on a day is due: the first default time, or, for a
 * "new time of day" step, the default time further from the call before it
 * (a tie goes to the second, so 1 PM between 11 AM and 3 PM gives 3 PM).
 */
export function slotMinutes(times: FollowUpTimes, slot: "default" | "new", lastAttemptAt: Date | null): number {
  if (slot === "default" || !lastAttemptAt) return times.firstSlotMinutes;
  const last = easternMinuteOfDay(lastAttemptAt);
  return Math.abs(last - times.firstSlotMinutes) > Math.abs(last - times.secondSlotMinutes)
    ? times.firstSlotMinutes
    : times.secondSlotMinutes;
}

/** What a step's due time depends on. */
export interface DueContext {
  /** Day 1, US Eastern, YYYY-MM-DD. */
  dayOne: string;
  times: FollowUpTimes;
  /** The latest call on the track (for "new time of day"). */
  lastAttemptAt: Date | null;
  /** The lead's agreed time (for the callback's first step). */
  agreedTime: Date | null;
  /** When the step is being set. */
  now: Date;
}

/**
 * When a step is due. A day step whose time has already passed (a step set
 * late, after the day it belonged to) is due now rather than in the past; an
 * agreed time that is missing or past is due now too.
 */
export function stepDueAt(step: Pick<TrackStep, "timing">, ctx: DueContext): Date {
  const { timing } = step;
  if (timing.at === "agreed") {
    return ctx.agreedTime && ctx.agreedTime.getTime() > ctx.now.getTime() ? ctx.agreedTime : ctx.now;
  }
  if (timing.at === "soon") return new Date(ctx.now.getTime() + timing.minutes * 60_000);
  if (timing.at === "now") return ctx.now;
  const minutes = slotMinutes(ctx.times, timing.slot, ctx.lastAttemptAt);
  const due = easternInstant(addDays(ctx.dayOne, timing.day - 1), Math.floor(minutes / 60), minutes % 60);
  return due.getTime() < ctx.now.getTime() ? ctx.now : due;
}

/**
 * Day 1 of a track starting with an outcome logged at `at`: that Eastern day;
 * for a callback with an agreed time still ahead, the agreed day (the
 * diagram's "Day 1, agreed time: Call").
 */
export function trackDayOne(kind: TrackKind, at: Date, agreedTime: Date | null, now: Date): string {
  if (kind === "callback" && agreedTime && agreedTime.getTime() > now.getTime()) return easternDate(agreedTime);
  return easternDate(at);
}

// --- Deciding -------------------------------------------------------------------

/** The lead's active track as the decision needs it. */
export interface TrackState {
  kind: TrackKind;
  variant: TrackVariant;
  stepIndex: number;
  /** The open step's due time; null if it has none open. */
  stepDueAt: Date | null;
}

export type TrackDecision =
  /** Nothing to do. */
  | { type: "none" }
  /** End the track and cancel its open step. */
  | { type: "stop" }
  /** Start this track (replacing the active one, if any). */
  | { type: "start"; kind: TrackKind; variant: TrackVariant }
  /** The open step is done: set the next one, or finish the track. */
  | { type: "advance" }
  /** The track carries on as it is (an outcome logged before the open step's day). */
  | { type: "keep" };

/**
 * What an outcome logged at `at` does to the lead's track (rules 1 and 3):
 *  - a yes, do not call, Closed for now or Missed meeting stops it;
 *  - Callback requested and Email requested start their tracks, replacing the
 *    active one (the same kind starts again: a new agreed time, a new email).
 *    The same outcome logged twice for one call (in the CRM and as the JustCall
 *    disposition) doesn't restart it: while the track is still on its first
 *    step, Email requested again, or Callback requested again with no new
 *    agreed time, keeps it;
 *  - a missed call (No answer, Voicemail) is the open step's outcome when the
 *    step is a call and its day has come: the next step follows. Before the
 *    step's day (a second try on Day 1) it changes nothing. With no track, it
 *    starts the No answer track;
 *  - Not interested and Nurture start the nurture track, or, on it, count as
 *    the open check-in when its day has come. Not interested on the 30/60-day
 *    cadence moves the lead to the 90-day one (a new nurture track);
 *  - anything else changes nothing.
 * Days are US Eastern calendar days. `newAgreedTime`: this change set a new
 * agreed time on the lead.
 */
export function decideOutcome(
  state: TrackState | null,
  status: LeadStatus,
  at: Date,
  { newAgreedTime = false }: { newAgreedTime?: boolean } = {},
): TrackDecision {
  const cls = outcomeClass(status);
  if (cls === "neutral") return { type: "none" };
  if (cls === "stop") return state ? { type: "stop" } : { type: "none" };
  const stepDayHasCome = !state?.stepDueAt || easternDate(at) >= easternDate(state.stepDueAt);
  if (cls === "missed") {
    if (!state) return { type: "start", kind: "no_answer", variant: null };
    const step = trackStep(state.kind, state.variant, state.stepIndex);
    // An email step is done by sending the email, not by a call.
    if (step?.action === "email") return { type: "keep" };
    return stepDayHasCome ? { type: "advance" } : { type: "keep" };
  }
  if ((cls === "nurture" || cls === "not_interested") && state?.kind === "nurture") {
    if (cls === "not_interested" && state.variant !== "after_not_interested") {
      return { type: "start", kind: "nurture", variant: "after_not_interested" };
    }
    return stepDayHasCome ? { type: "advance" } : { type: "keep" };
  }
  if (state && state.stepIndex === 0 && ((cls === "email" && state.kind === "email") || (cls === "callback" && state.kind === "callback" && !newAgreedTime))) {
    return { type: "keep" };
  }
  const track = trackForOutcome(status)!;
  return { type: "start", kind: track.kind, variant: track.variant };
}

/** The lead's latest track, as `missedCallAlreadyCounted` needs it. */
export interface EndedTrack {
  kind: TrackKind;
  status: TrackStatus;
  endedAt: Date | null;
}

/**
 * A missed call logged on a lead that is still in Closed for now because its
 * No answer track finished on that Eastern day (or later): the same call
 * logged twice (in the CRM and as the JustCall disposition, in either order),
 * or another try that day. It doesn't start a new track and the lead stays
 * Closed for now (rule 1: "Three unsuccessful calls can move lead to closed
 * for now"). A missed call on a later day reopens it on a new No answer track
 * (rule 3).
 */
export function missedCallAlreadyCounted(
  last: EndedTrack | null,
  status: LeadStatus,
  statusBefore: LeadStatus,
  at: Date,
): boolean {
  if (outcomeClass(status) !== "missed" || statusBefore !== "closed_for_now") return false;
  if (!last || last.kind !== "no_answer" || last.status !== "finished" || !last.endedAt) return false;
  return easternDate(at) <= easternDate(last.endedAt);
}

// --- Settings -------------------------------------------------------------------

const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;

/** "15:30" (a time input's value) → 930; null when it isn't a time. */
export function parseTimeOfDay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = TIME_PATTERN.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 930 → "15:30" (a time input's value). */
export function timeInputValue(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** 930 → "3:30 PM". */
export function formatTimeOfDay(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
}

export type FollowUpTimesResult = { ok: true; times: FollowUpTimes } | { ok: false; field: "first" | "second"; error: string };

/** Reads Settings' two times ("HH:MM", Eastern); they must be real times at least an hour apart. */
export function parseFollowUpTimes(input: unknown): FollowUpTimesResult {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const first = parseTimeOfDay(raw.first);
  if (first === null) return { ok: false, field: "first", error: "Enter the first time of day, like 11:00." };
  const second = parseTimeOfDay(raw.second);
  if (second === null) return { ok: false, field: "second", error: "Enter the second time of day, like 15:00." };
  if (Math.abs(first - second) < MIN_SLOT_GAP_MINUTES) {
    return { ok: false, field: "second", error: "The two times must be at least an hour apart, so a new time of day is a different one." };
  }
  return { ok: true, times: { firstSlotMinutes: first, secondSlotMinutes: second } };
}

/**
 * A line under "Change status with a note"'s status: what saving it does to
 * the follow-up, so a rep knows the note is what logs the outcome. Null for a
 * status that does nothing to it.
 */
export function followUpHint(status: LeadStatus): string | null {
  switch (outcomeClass(status)) {
    case "missed":
      return "With a note, this logs the call: it starts the No answer follow-up, or moves the current follow-up to its next step.";
    case "callback":
      return "With a note, this starts the Callback requested follow-up: a call at the agreed time, then Day 3 and Day 6 if it doesn't connect.";
    case "email":
      return "With a note, this starts the Email requested follow-up: send the email within 15 minutes, then a Day 3 call.";
    case "not_interested":
      return "With a note, this moves the lead to Nurture, with a first check-in after 90 days.";
    case "nurture":
      return "With a note, this starts Nurture: call and email after 30 days, after 60 days, then every 90 days.";
    case "stop":
      return "This stops the lead's follow-up and cancels its open step.";
    default:
      return null;
  }
}

// --- Timeline -------------------------------------------------------------------

/** The task's note for a step: what to do, plus a line when the callback has no agreed time to go by. */
export function stepNote(step: TrackStep, ctx: Pick<DueContext, "agreedTime" | "now">): string {
  if (step.timing.at === "agreed" && !(ctx.agreedTime && ctx.agreedTime.getTime() > ctx.now.getTime())) {
    return `${step.note} No agreed time ahead was saved with this outcome, so it's due now: agree a time with them and edit this step's due time, or set the lead's agreed time.`;
  }
  return step.note;
}

/** "No answer follow-up started. Day 1 is Dec 31, 2026." */
export function trackStartedLine(kind: TrackKind, dayOne: string): string {
  return `${TRACK_LABELS[kind]} follow-up started. Day 1 is ${formatLongDate(dayOne)}.`;
}
