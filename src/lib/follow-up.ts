import type { FollowUpTemplateKey } from "./email-templates";
import type { LeadStatus } from "./status-values";
import { addDays, daysBetween, easternDate, easternInstant, easternParts, formatEasternMoment, formatLongDate, formatShortDate } from "./time";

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
 * Track 2 (unit 3.7c, rule 10):
 *  - Meeting booked (the meeting time is the lead's agreed time): invite and
 *    email within 15 min (since Run 3 the calendar invite from the company
 *    calendar, sent by the CRM when the rep confirms it; R04: due by the
 *    meeting's start when that is sooner) → email to confirm, the day before
 *    the meeting → call, then email the link, the morning of → the meeting
 *    itself, held by Hunza. The track ends with its last step; the CRM moves
 *    the lead nowhere (how the meeting went is the rep's to log). R04: a
 *    reminder whose time has already passed when it would be set (a meeting
 *    less than a day away) is skipped, not created (`meetingReminderPassed`).
 *  - Missed meeting: call after 5 min → email new times after 15 min → call
 *    the next day → Day 3 email → Day 7 final call → Nurture. A lead that
 *    answers (any outcome with a track of its own) leaves it for that track.
 *
 * Days (rule 2): Day 1 is the US Eastern calendar day the track starts; every
 * calendar day counts, Sundays included (user, 2026-12-30). A step is due at
 * the first default time of day admins set on Settings; a "new time of day"
 * step goes to whichever of the two default times is further from the call
 * before it.
 */

export const TRACK_KINDS = ["no_answer", "callback", "email", "nurture", "meeting", "missed_meeting"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];
/** A nurture started by Not interested: first check-in after 90 days, then every 90 days. */
export type TrackVariant = "after_not_interested" | null;
/** Unit 5.5a: `paused`, the lead replied by email; still the lead's running track (src/lib/track-pause.ts). */
export type TrackStatus = "active" | "paused" | "finished" | "stopped" | "replaced";
/** How a track that is no longer running ended. */
export type TrackEndStatus = Exclude<TrackStatus, "active" | "paused">;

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
  meeting: "Meeting booked",
  missed_meeting: "Missed meeting",
};

// --- Outcomes -------------------------------------------------------------------

/**
 * What a logged outcome means for the tracks:
 *  - `missed`: nobody answered (No answer, Voicemail);
 *  - `callback`, `email`: their tracks;
 *  - `nurture` (the rep logged Nurture: bad timing) and `not_interested`;
 *  - `meeting`, `missed_meeting` (unit 3.7c): track 2. Meeting booked is a
 *    yes, so it ends whatever track was running, and starts its own;
 *  - `stop`: "a yes stops everything else", or they asked us to stop, or the
 *    lead is closed (Interested, Do not call, Closed for now);
 *  - `neutral`: no track starts and the current one carries on (New, Not
 *    connected, which a wrong number lands on, Requested more info).
 */
export type OutcomeClass =
  | "missed"
  | "callback"
  | "email"
  | "nurture"
  | "not_interested"
  | "meeting"
  | "missed_meeting"
  | "stop"
  | "neutral";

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
    case "meeting_booked":
      return "meeting";
    case "missed_meeting":
      return "missed_meeting";
    case "interested":
    case "do_not_call":
    case "closed_for_now":
    // Unit 4.1b: Won stops the track like Interested; no track starts.
    case "won":
      return "stop";
    default:
      return "neutral";
  }
}

/**
 * A status that stops the lead's track whatever path sets it (rule 3): a
 * person's status change (the record, the slide-over, the board, a bulk
 * change), JustCall or Instantly. Do not call and Trash stop it too (the
 * engine checks the flag and `deletedAt`). Unit 3.7c: Meeting booked and
 * Missed meeting logged as an outcome end the running track by starting their
 * own instead. Unit 3.7e (rule 1a): every person's status change is a logged
 * outcome, note or not (Undo aside), so from a person they start their track;
 * set without an outcome (Instantly's "Meeting booked", Undo) they only stop it.
 * Unit 4.1b: Won stops it, with "won" as the end reason, and starts nothing.
 */
export const TRACK_STOP_STATUSES: ReadonlySet<LeadStatus> = new Set([
  "interested",
  "meeting_booked",
  "do_not_call",
  "closed_for_now",
  "missed_meeting",
  "won",
]);

/** The statuses whose outcome, logged again (unit 3.7e: with or without a note), means something for the track ("No answer (again)"). */
export const REPEATABLE_OUTCOMES: ReadonlySet<LeadStatus> = new Set([
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "not_interested",
  "nurture",
  // Unit 3.7c: Meeting booked again with a new time reschedules; Missed meeting again (the CRM and JustCall).
  "meeting_booked",
  "missed_meeting",
]);

// --- Steps ----------------------------------------------------------------------

/** When a step is due. */
export type StepTiming =
  /** At the time agreed with the lead (`leads.agreedTime`). */
  | { at: "agreed" }
  /**
   * This many minutes after the step is set ("within 15 min"). R04 (Run 3):
   * `byMeeting`, the Meeting booked invite: never later than the meeting's
   * start (the effective deadline is the earlier of the two).
   */
  | { at: "soon"; minutes: number; byMeeting?: boolean }
  /** As soon as it is set ("right after"). */
  | { at: "now" }
  /** On Day `day` (Day 1 = the track's first day), at a default time of day. */
  | { at: "day"; day: number; slot: "default" | "new" }
  /** Unit 3.7c: this many minutes after the track started (Missed meeting's "After 5 min", "After 15 min"). */
  | { at: "after_start"; minutes: number }
  /**
   * Unit 3.7c: by the meeting (the lead's agreed time): `before`, the day
   * before it at the first default time of day; `morning`, the meeting's own
   * day at that time, but no later than an hour before the meeting.
   */
  | { at: "meeting"; when: "before" | "morning" };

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
  /** Unit 3.7c: the template of a track 2 step that sends an email (track 1's are chosen in `stepTemplateKey`). */
  template?: FollowUpTemplateKey;
}

const SEND_HINT = "Use Write email: it opens the email filled in from this step's template, to edit and send. Sending it from there completes this step; nothing is sent automatically.";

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
      note: "They asked for an email. Use Write email: it opens the email filled in from this step's template (or its AI draft, once one is ready), to edit and send. Sending it from there completes this step; nothing is sent automatically.",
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
      note: "The Day 3 call didn't connect. Email them again now. Use Write email: sending it from there completes this step; nothing is sent automatically.",
    },
    {
      action: "call",
      timing: { at: "day", day: 5, slot: "default" },
      name: "Day 5 final call",
      note: `Final call. If it doesn't connect, the lead moves to Nurture. ${LOG_HINT}`,
    },
  ],
  // Unit 3.7c (rule 10): "Within 15 min: Invite and email" → "Day before: Email to confirm" →
  // "Morning of: Call, then email the link" → the meeting (Hunza).
  meeting: [
    {
      action: "email",
      // R04 (Run 3): due 15 minutes after the agreement, or at the meeting's start when that is sooner.
      timing: { at: "soon", minutes: 15, byMeeting: true },
      name: "Invite and email within 15 min",
      note: "They agreed a meeting. Send the calendar invite with Prepare invite: the CRM puts the meeting on the company calendar (Hunza is the host) and Google Calendar emails the invite, with the Google Meet link, to the lead. Sending it completes this step; nothing else does. It is due by the meeting's start at the latest; once the meeting has started, no invite goes out for that slot.",
      template: "follow_up.meeting.invite",
    },
    {
      action: "email",
      timing: { at: "meeting", when: "before" },
      name: "Email to confirm, the day before",
      note: `The meeting is tomorrow. Email them to confirm it. ${SEND_HINT}`,
      template: "follow_up.meeting.confirm",
    },
    {
      action: "call_email",
      timing: { at: "meeting", when: "morning" },
      name: "Call, then email the link, the morning of",
      // Unit 3.13: the email opens with its AI draft when there is one, and carries the meeting's Google Meet link when the CRM has it.
      note: "The meeting is today. Call to remind them, then email the meeting link (Write email fills in the email, from its AI draft when there is one, with the Google Meet link when the CRM has it; otherwise paste the link from the calendar invite). Sending it from there completes this step, or complete it by hand. Nothing is sent automatically.",
      template: "follow_up.meeting.link",
    },
  ],
  // Unit 3.7c (rule 10): "After 5 min: Call" → "After 15 min: Email new times" → "Next day: Call" →
  // "Day 3: Email" → "Day 7: Final call" → Nurture.
  missed_meeting: [
    {
      action: "call",
      timing: { at: "after_start", minutes: 5 },
      name: "Call after 5 min",
      note: `They missed the meeting. Call them. If they answer, log what they said and the follow-up that fits takes over. ${LOG_HINT}`,
    },
    {
      action: "email",
      timing: { at: "after_start", minutes: 15 },
      name: "Email new times after 15 min",
      note: `Email them to find a new time for the meeting. ${SEND_HINT}`,
      template: "follow_up.missed_meeting.new_times",
    },
    {
      action: "call",
      timing: { at: "day", day: 2, slot: "default" },
      name: "Call the next day",
      note: `Call to find a new time for the meeting. ${LOG_HINT}`,
    },
    {
      action: "email",
      timing: { at: "day", day: 3, slot: "default" },
      name: "Day 3 email",
      note: `Email them once more about a new time. ${SEND_HINT}`,
      template: "follow_up.missed_meeting.day3",
    },
    {
      action: "call",
      timing: { at: "day", day: 7, slot: "default" },
      name: "Day 7 final call",
      note: `Final call. If it doesn't connect, the lead moves to Nurture. ${LOG_HINT}`,
    },
  ],
};

/** Unit 3.7c: the morning-of step is due no later than this long before the meeting. */
export const MEETING_MORNING_LEAD_MINUTES = 60;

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
    note: "They talked to us but aren't ready. Call and email to check in (Write email fills in the email from the template or its AI draft). Log the call's outcome, send the email from this step, or complete it by hand; the next check-in follows. It goes on until they say yes or ask us to stop.",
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
  // Unit 3.7c: track 2's emails name their template on the step.
  if (kind === "meeting" || kind === "missed_meeting") return TRACK_STEPS[kind][index]?.template ?? null;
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
    action: base.action,
    timing: base.timing,
    name: base.name,
    note: base.note,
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
 * answered"). `dayOne` is the track's Day 1 (US Eastern). Unit 3.7c:
 * `meetingAt`, the meeting time (the lead's agreed time) for the Meeting
 * booked steps.
 */
export function stepWhenText(
  step: Pick<TrackStep, "timing">,
  dayOne: string,
  {
    meetingAt = null,
    shiftDays = 0,
  }: {
    meetingAt?: Date | string | null;
    /** Unit 3.21: the track's steps were moved this many days by rescheduling (`lead_tracks.shift_days`). */
    shiftDays?: number;
  } = {},
): string {
  const { timing } = step;
  if (timing.at === "agreed") return "At the time agreed with them";
  if (timing.at === "soon") return timing.byMeeting ? `Within ${timing.minutes} minutes, or by the meeting's start if that is sooner` : `Within ${timing.minutes} minutes`;
  if (timing.at === "now") return "Right after the call before it, if that call isn't answered";
  if (timing.at === "after_start") return `${timing.minutes} minutes after it was logged`;
  if (timing.at === "meeting") {
    const words = timing.when === "before" ? "The day before the meeting" : "The morning of the meeting";
    if (!meetingAt) return `${words} (no meeting time saved yet)`;
    const day = easternDate(new Date(meetingAt));
    return `${words}, ${formatShortDate(timing.when === "before" ? addDays(day, -1) : day)}`;
  }
  const moved = shiftDays ? ` (moved ${shiftWords(shiftDays)})` : "";
  return `Day ${timing.day}, ${formatShortDate(addDays(dayOne, timing.day - 1 + shiftDays))}${moved}${timing.slot === "new" ? ", at a new time of day" : ""}`;
}

/** Unit 3.7a-2 (done rule 5): how the track ends, for the Follow-up panel. */
export function trackEndText(kind: TrackKind): string {
  if (kind === "no_answer") return "If the last call isn't answered either, the lead moves to Closed for now.";
  if (kind === "callback" || kind === "email" || kind === "missed_meeting") {
    return `If the ${kind === "missed_meeting" ? "final" : "last"} call doesn't connect, the lead moves to Nurture: call and email after 30 days, after 60 days, then every 90 days.`;
  }
  if (kind === "meeting") {
    return "The meeting itself, held by Hunza. Afterwards, log how it went (Interested, Missed meeting or another outcome): the CRM doesn't move the lead by itself.";
  }
  return "Then every 90 days, until they say yes or ask us to stop.";
}

/**
 * Where the lead goes when the track's last step is done (rule 3); null for
 * nurture, which goes on, and for Meeting booked (unit 3.7c), after which
 * the rep logs how the meeting went.
 */
export function trackEndStatus(kind: TrackKind): LeadStatus | null {
  if (kind === "no_answer") return "closed_for_now";
  if (kind === "callback" || kind === "email" || kind === "missed_meeting") return "nurture";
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
    case "meeting":
      return { kind: "meeting", variant: null };
    case "missed_meeting":
      return { kind: "missed_meeting", variant: null };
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
  /** The lead's agreed time (for the callback's first step; unit 3.7c: the meeting time). */
  agreedTime: Date | null;
  /** When the step is being set. */
  now: Date;
  /** Unit 3.7c: when the track started (for "After 15 min"); `now` when not given. */
  startedAt?: Date | null;
  /**
   * Unit 3.21 (done rule reschedule-step.md 2): how far people have moved the
   * track by rescheduling its steps (`lead_tracks.shift_days`,
   * `shift_minutes`). A day step is due `shiftDays` later, an "after N
   * minutes" step `shiftMinutes` later; 0 when not given.
   */
  shiftDays?: number;
  shiftMinutes?: number;
}

/** Unit 3.7c: the lead's agreed time as the meeting's, when it is still ahead; else null. */
export function meetingAhead(ctx: Pick<DueContext, "agreedTime" | "now">): Date | null {
  return ctx.agreedTime && ctx.agreedTime.getTime() > ctx.now.getTime() ? ctx.agreedTime : null;
}

/**
 * When a step is due. A day step whose time has already passed (a step set
 * late, after the day it belonged to) is due now rather than in the past; an
 * agreed time that is missing or past is due now too. Unit 3.7c: with no
 * meeting time ahead, the meeting's steps are due now and their note says so.
 * R04 (Run 3): the engine skips a meeting reminder whose time has passed
 * before it asks for its due time (`meetingReminderPassed`), and the invite
 * is due by the meeting's start when that is sooner than 15 minutes.
 */
export function stepDueAt(step: Pick<TrackStep, "timing">, ctx: DueContext): Date {
  const { timing } = step;
  const notPast = (due: Date) => (due.getTime() < ctx.now.getTime() ? ctx.now : due);
  if (timing.at === "agreed") {
    return ctx.agreedTime && ctx.agreedTime.getTime() > ctx.now.getTime() ? ctx.agreedTime : ctx.now;
  }
  if (timing.at === "soon") {
    const due = new Date(ctx.now.getTime() + timing.minutes * 60_000);
    // R04: the invite is due by the meeting's start when that comes before the 15-minute policy deadline.
    const meeting = timing.byMeeting ? meetingAhead(ctx) : null;
    return meeting && meeting.getTime() < due.getTime() ? meeting : due;
  }
  if (timing.at === "now") return ctx.now;
  if (timing.at === "after_start") {
    return notPast(new Date((ctx.startedAt ?? ctx.now).getTime() + (timing.minutes + (ctx.shiftMinutes ?? 0)) * 60_000));
  }
  const first = ctx.times.firstSlotMinutes;
  if (timing.at === "meeting") {
    const meeting = meetingAhead(ctx);
    if (!meeting) return ctx.now;
    const meetingDay = easternDate(meeting);
    const day = timing.when === "before" ? addDays(meetingDay, -1) : meetingDay;
    let due = easternInstant(day, Math.floor(first / 60), first % 60);
    // An early meeting: the morning call still comes before it.
    const latest = meeting.getTime() - MEETING_MORNING_LEAD_MINUTES * 60_000;
    if (timing.when === "morning" && due.getTime() > latest) due = new Date(latest);
    return notPast(due);
  }
  const minutes = slotMinutes(ctx.times, timing.slot, ctx.lastAttemptAt);
  return notPast(easternInstant(addDays(ctx.dayOne, timing.day - 1 + (ctx.shiftDays ?? 0)), Math.floor(minutes / 60), minutes % 60));
}

/**
 * R04 (Run 3): a Meeting booked reminder (the day-before email, the
 * morning-of call) whose own time has already passed when it would be set:
 * it is skipped, not created (a short-notice meeting has no use for a
 * day-before email). Also every reminder once the meeting itself has started.
 * With no meeting time saved at all the step is not skipped (it is due now
 * and its note asks for the time, as before).
 */
export function meetingReminderPassed(step: Pick<TrackStep, "timing">, ctx: Pick<DueContext, "agreedTime" | "now" | "times">): boolean {
  const { timing } = step;
  if (timing.at !== "meeting" || !ctx.agreedTime) return false;
  const meeting = ctx.agreedTime;
  if (meeting.getTime() <= ctx.now.getTime()) return true;
  const first = ctx.times.firstSlotMinutes;
  const meetingDay = easternDate(meeting);
  const day = timing.when === "before" ? addDays(meetingDay, -1) : meetingDay;
  let due = easternInstant(day, Math.floor(first / 60), first % 60);
  const latest = meeting.getTime() - MEETING_MORNING_LEAD_MINUTES * 60_000;
  if (timing.when === "morning" && due.getTime() > latest) due = new Date(latest);
  return due.getTime() < ctx.now.getTime();
}

/**
 * R04 (Run 3): the invite's two deadlines when a meeting is agreed: the
 * 15-minute policy deadline (kept in history) and the effective one, the
 * earlier of that and the meeting's start. `meetingFirst`: the start wins.
 */
export function inviteDeadlines(agreedTime: Date | null, now: Date): { policy: Date; effective: Date; meetingFirst: boolean } {
  const invite = TRACK_STEPS.meeting[0];
  const minutes = invite.timing.at === "soon" ? invite.timing.minutes : 15;
  const policy = new Date(now.getTime() + minutes * 60_000);
  const meeting = agreedTime && agreedTime.getTime() > now.getTime() ? agreedTime : null;
  const meetingFirst = Boolean(meeting && meeting.getTime() < policy.getTime());
  return { policy, effective: meetingFirst ? meeting! : policy, meetingFirst };
}

/** R04: the timeline's words for the invite's deadlines ("Invite due by 2:35 PM ET, the meeting's start; the 15-minute policy deadline was 2:45 PM ET."). */
export function inviteDeadlineLine(agreedTime: Date | null, now: Date): string {
  const { policy, effective, meetingFirst } = inviteDeadlines(agreedTime, now);
  return meetingFirst
    ? `Invite due by ${formatEasternMoment(effective)}, the meeting's start (earlier than the 15-minute policy deadline, ${formatEasternMoment(policy)}).`
    : `Invite due by ${formatEasternMoment(policy)} (15 minutes after the meeting was agreed).`;
}

/** R04: the invite step of the Meeting booked track (its first step). */
export function isInviteStep(kind: string | null | undefined, index: number | null | undefined): boolean {
  return kind === "meeting" && index === 0;
}

// --- Rescheduling (unit 3.21) ------------------------------------------------------

/**
 * Unit 3.21 (done rule reschedule-step.md 2): what moving a step from `from`
 * to `to` adds to its track's shift. `days`: US Eastern calendar days between
 * the two (a Day 3 step moved two days later is 2, whatever the times of
 * day), so the day steps after it keep their spacing and their default times
 * (rule 3: the default times don't change); `minutes`: the exact difference,
 * for "after N minutes" steps (Missed meeting's "Email new times after 15
 * min" stays 10 minutes after the call before it).
 */
export function rescheduleShift(from: Date, to: Date): { days: number; minutes: number } {
  return {
    days: daysBetween(easternDate(from), easternDate(to)),
    minutes: Math.round((to.getTime() - from.getTime()) / 60_000),
  };
}

/** "2 days later", "1 day earlier". */
export function shiftWords(days: number): string {
  const n = Math.abs(days);
  return `${n} ${n === 1 ? "day" : "days"} ${days > 0 ? "later" : "earlier"}`;
}

/**
 * Unit 3.21: the line under "… moved from … to …" on the timeline, saying
 * what happens to the rest of the track (rule 2), or null when nothing comes
 * after the step (the last step: the track's end is unchanged) or nothing
 * moves (moved within its day).
 */
export function rescheduleFollowUpLine(kind: TrackKind, variant: TrackVariant, index: number, shiftDays: number): string | null {
  const later: TrackStep[] = [];
  // Nurture never ends (every check-in is a day step): its next check-in stands for the rest.
  const last = kind === "nurture" ? index + 1 : (trackLength(kind) ?? 0) - 1;
  for (let i = index + 1; i <= last; i++) {
    const step = trackStep(kind, variant, i);
    if (step) later.push(step);
  }
  if (!later.length) return null;
  if (!later.some((s) => s.timing.at === "day" || s.timing.at === "after_start")) {
    return kind === "meeting" ? "The steps after it still go by the meeting time." : null;
  }
  if (shiftDays === 0) return null;
  const end = trackEndStatus(kind);
  return `The steps after it move ${shiftWords(shiftDays)} too, keeping their spacing${
    end ? `; the follow-up still ends the same way.` : kind === "nurture" ? "; the check-ins go on every 90 days from there." : "."
  }`;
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
 *  - a yes (Interested), do not call or Closed for now stops it;
 *  - unit 3.7c: Meeting booked starts its track, replacing the active one
 *    (it is a yes, so whatever ran ends); on the Meeting booked track, it
 *    keeps it unless it brings a new meeting time (rescheduled: the track
 *    starts again). Missed meeting starts its track, replacing the active one
 *    (the Meeting booked track included); logged again while its first step
 *    is open (the CRM and JustCall), it keeps it. A lead that answers during
 *    the Missed meeting track returns to an active track: Callback requested,
 *    Email requested, Meeting booked, Not interested, Nurture start theirs
 *    and Interested stops it, as below;
 *  - Callback requested and Email requested start their tracks, replacing the
 *    active one (the same kind starts again: a new agreed time, a new email).
 *    The same outcome logged twice for one call (in the CRM and as the JustCall
 *    disposition) doesn't restart it: while the track is still on its first
 *    step, Email requested again, or Callback requested again with no new
 *    agreed time, keeps it;
 *  - a missed call (No answer, Voicemail) is the open step's outcome when the
 *    step is a call and its day has come: the next step follows. Before the
 *    step's day (a second try on Day 1) it changes nothing. With no track, it
 *    starts the No answer track. Unit 3.7c: on the Meeting booked track it
 *    changes nothing (the meeting stands; its steps are done by sending
 *    their emails or completing them);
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
  if (cls === "meeting") {
    if (state?.kind === "meeting" && !newAgreedTime) return { type: "keep" };
    return { type: "start", kind: "meeting", variant: null };
  }
  if (cls === "missed_meeting") {
    if (state?.kind === "missed_meeting" && state.stepIndex === 0) return { type: "keep" };
    return { type: "start", kind: "missed_meeting", variant: null };
  }
  if (cls === "missed") {
    if (!state) return { type: "start", kind: "no_answer", variant: null };
    // Unit 3.7c: an unanswered call doesn't move the Meeting booked track on; the meeting stands.
    if (state.kind === "meeting") return { type: "keep" };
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
 * the follow-up, with or without a note (unit 3.7e, done rule 1a). Null for a
 * status that does nothing to it.
 */
export function followUpHint(status: LeadStatus): string | null {
  switch (outcomeClass(status)) {
    case "missed":
      return "Saving this logs the call: it starts the No answer follow-up, or moves the current follow-up to its next step.";
    case "callback":
      return "Saving this starts the Callback requested follow-up: a call at the agreed time, then Day 3 and Day 6 if it doesn't connect.";
    case "email":
      return "Saving this starts the Email requested follow-up: send the email within 15 minutes, then a Day 3 call.";
    case "not_interested":
      return "Saving this moves the lead to Nurture, with a first check-in after 90 days.";
    case "nurture":
      return "Saving this starts Nurture: call and email after 30 days, after 60 days, then every 90 days.";
    case "meeting":
      return "Saving this starts the Meeting booked follow-up: the invite and an email within 15 minutes, an email the day before, then a call and the link the morning of.";
    case "missed_meeting":
      return "Saving this starts the Missed meeting follow-up: a call after 5 minutes, an email with new times after 15, a call the next day, a Day 3 email and a Day 7 final call, then Nurture.";
    case "stop":
      return "This stops the lead's follow-up and cancels its open step.";
    default:
      return null;
  }
}

// --- Timeline -------------------------------------------------------------------

/**
 * The task's note for a step: what to do, plus a line when the callback has
 * no agreed time to go by, or (unit 3.7c) the meeting has no time ahead.
 */
export function stepNote(step: TrackStep, ctx: Pick<DueContext, "agreedTime" | "now">): string {
  if (step.timing.at === "agreed" && !(ctx.agreedTime && ctx.agreedTime.getTime() > ctx.now.getTime())) {
    return `${step.note} No agreed time ahead was saved with this outcome, so it's due now: agree a time with them and edit this step's due time, or set the lead's agreed time.`;
  }
  if (step.kind === "meeting" && !meetingAhead(ctx)) {
    return `${step.note} No meeting time ahead is saved on the lead${step.timing.at === "meeting" ? ", so this step is due now" : ""}: set the lead's Agreed time (ET) to the meeting time, so the emails and the next steps use it.`;
  }
  return step.note;
}

/** "No answer follow-up started. Day 1 is Dec 31, 2026." Unit 3.7c: the Meeting booked track names the meeting time. */
export function trackStartedLine(kind: TrackKind, dayOne: string, { meetingAt = null }: { meetingAt?: Date | null } = {}): string {
  if (kind === "meeting") {
    return `${TRACK_LABELS[kind]} follow-up started. ${meetingAt ? `The meeting is ${formatEasternMoment(meetingAt)}.` : "No meeting time is saved yet."}`;
  }
  return `${TRACK_LABELS[kind]} follow-up started. Day 1 is ${formatLongDate(dayOne)}.`;
}
