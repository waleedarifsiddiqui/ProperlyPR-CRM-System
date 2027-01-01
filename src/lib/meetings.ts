import { leadZone, zoneLabel, type LeadZone } from "./lead-zone";
import { SHARED_SENDER_EMAIL } from "./shared-sender";
import type { LeadStatus } from "./status-values";
import type { CalendarConnection, SlotCalendar } from "./meeting-state";
import { addDays, dateIn, EASTERN, formatDayIn, formatEasternMoment, formatTimeIn, formatWeekdayIn, zoneInstant } from "./time";

/**
 * Meetings (unit 5.6; done rules docs/done/meetings.md 1–6; since unit 3.19a
 * every meeting is on the company calendar, docs/done/company-calendar.md,
 * which wins where the two differ). The pure parts,
 * safe in the browser and on the server: the Calendar scopes, what the
 * connect trip says, the views the screens get, the free-slot arithmetic,
 * the guests list, and the words written to Google and to the timeline.
 */

/** Create, change and cancel events on the company calendar. */
export const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
/**
 * The company calendar's busy times (`freebusy.query`). Google's reference lists
 * `calendar.events.freebusy` among the scopes that method accepts and not
 * `calendar.events`, so the CRM asks for both (docs/deployment.md).
 */
export const CALENDAR_FREEBUSY_SCOPE = "https://www.googleapis.com/auth/calendar.events.freebusy";
export const CALENDAR_SCOPES = [CALENDAR_EVENTS_SCOPE, CALENDAR_FREEBUSY_SCOPE] as const;

/** Whether a space-separated scope list holds every Calendar scope the CRM needs. */
export function hasCalendarScopes(scope: string): boolean {
  const granted = new Set(scope.split(/\s+/).filter(Boolean));
  return CALENDAR_SCOPES.every((s) => granted.has(s));
}

/** What `/api/calendar/connect`'s return trip says (`CALENDAR_RESULT_COOKIE`), and what Settings shows for it. */
export const CALENDAR_CONNECT_RESULTS = {
  connected: "The company meetings calendar is connected. Every meeting booked from the CRM now goes on it.",
  denied: "Google wasn't given permission, so the company calendar is still not connected. Nothing was stored. Connect again when you're ready.",
  no_scope:
    "Google didn't give the CRM permission to see the calendar's free times and add events to it. Nothing was stored. Connect again and leave both calendar boxes ticked.",
  api_disabled:
    "Google Calendar isn't switched on for the CRM yet (the Google Calendar API isn't enabled in its Google Cloud project). Nothing was stored. Enable it, then connect again.",
  wrong_account:
    "That account can't hold the company calendar: choose a properlypr.com Google Workspace account (Hunza's). Nothing was stored.",
  not_allowed: "Only an admin can connect the company meetings calendar. Nothing was stored.",
  no_refresh:
    "Google didn't give the CRM lasting permission. Nothing was stored. Connect again; if it keeps happening, remove the CRM at myaccount.google.com/permissions first.",
  expired: "That took too long or was started in another tab. Connect again.",
  not_configured: "Google isn't set up on this server. Ask an admin.",
  failed: "Connecting Google Calendar didn't finish. Nothing was stored. Try again in a moment.",
} as const;

export type CalendarConnectResult = keyof typeof CALENDAR_CONNECT_RESULTS;

export function isCalendarConnectResult(value: unknown): value is CalendarConnectResult {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CALENDAR_CONNECT_RESULTS, value);
}

/** Two minutes, readable by the page, no secret in it (like the mailbox's `ppcrm.gmail-result`). */
export const CALENDAR_RESULT_COOKIE = "ppcrm.calendar-result";
export const CALENDAR_RESULT_MAX_AGE_S = 120;

/** The connect result in a `document.cookie` string, if there is one. */
export function readCalendarResult(cookieHeader: string): CalendarConnectResult | null {
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CALENDAR_RESULT_COOKIE) {
      const value = decodeURIComponent(rest.join("="));
      return isCalendarConnectResult(value) ? value : null;
    }
  }
  return null;
}

/** The account the company calendar is meant to be (Hunza's): Google's account chooser is opened on it. */
export const COMPANY_CALENDAR_HINT = SHARED_SENDER_EMAIL;

/** Settings' "Company meetings calendar" card (admins only, unit 3.19a). */
export interface CompanyCalendarView {
  /** The OAuth client is set up on this server. */
  configured: boolean;
  connected: boolean;
  /** The connected Google account (the organizer of every meeting), or null. */
  email: string | null;
  connectedAt: string | null;
  connectedByName: string | null;
  /** Google stopped accepting the permission: connect again. */
  needsReconnect: boolean;
  lastError: string | null;
  lastSyncedAt: string | null;
  /** Meetings booked before unit 3.19a on reps' own calendars (no longer synced): all, and those still ahead. */
  repCalendarMeetings: { total: number; upcoming: number };
}

export const MEETING_DURATIONS = [15, 30, 45, 60] as const;
export type MeetingDuration = (typeof MEETING_DURATIONS)[number];
export const DEFAULT_MEETING_DURATION: MeetingDuration = 30;

export function isMeetingDuration(value: unknown): value is MeetingDuration {
  return typeof value === "number" && (MEETING_DURATIONS as readonly number[]).includes(value);
}

/** Offered slots: the lead's working day, 9 AM to 5 PM in their zone, every half hour. */
export const SLOT_DAY_START_HOUR = 9;
export const SLOT_DAY_END_HOUR = 17;
export const SLOT_STEP_MINUTES = 30;
/** Nothing sooner than this from now, so the lead gets the invite before the meeting. */
export const SLOT_LEAD_MINUTES = 60;
/** How many working days (Monday to Friday, in the lead's zone) the panel offers. */
export const SLOT_DAYS = 10;
export const MAX_GUESTS = 10;

export interface BusyRange {
  start: string;
  end: string;
}

export interface FreeSlot {
  start: string;
  end: string;
}

export interface SlotDay {
  /** YYYY-MM-DD in the lead's zone. */
  date: string;
  slots: FreeSlot[];
}

/** The lead's zone for meetings: theirs when known, else Eastern (how the CRM shows times), said so on screen. */
export function meetingZone(lead: { mailingAddress: string | null; phone: string | null }): { zone: string; known: LeadZone | null } {
  const known = leadZone(lead);
  return { zone: known?.zone ?? EASTERN, known };
}

function isWeekend(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 || day === 6;
}

/** The next `count` working days (Monday to Friday) in `zone`, from today there. */
export function bookingDays(now: Date, zone: string, count = SLOT_DAYS): string[] {
  const out: string[] = [];
  let date = dateIn(now, zone);
  for (let i = 0; out.length < count && i < count * 3; i++) {
    if (!isWeekend(date)) out.push(date);
    date = addDays(date, 1);
  }
  return out;
}

function overlaps(start: number, end: number, busy: { start: number; end: number }[]): boolean {
  return busy.some((b) => start < b.end && end > b.start);
}

/**
 * Rule 2: the free slots, from the company calendar's busy times. For each
 * of `days` (dates in the lead's zone), every `SLOT_STEP_MINUTES` from 9 AM
 * to the last start that ends by 5 PM in that zone, leaving out a slot that
 * overlaps a busy range or starts less than `SLOT_LEAD_MINUTES` from now.
 */
export function freeSlots(input: {
  busy: BusyRange[];
  now: Date;
  zone: string;
  days: string[];
  durationMinutes: number;
}): SlotDay[] {
  const busy = input.busy
    .map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start);
  const earliest = input.now.getTime() + SLOT_LEAD_MINUTES * 60_000;
  const length = input.durationMinutes * 60_000;
  return input.days.map((date) => {
    const slots: FreeSlot[] = [];
    const dayEnd = zoneInstant(input.zone, date, SLOT_DAY_END_HOUR, 0).getTime();
    for (let minutes = SLOT_DAY_START_HOUR * 60; ; minutes += SLOT_STEP_MINUTES) {
      const start = zoneInstant(input.zone, date, Math.floor(minutes / 60), minutes % 60).getTime();
      const end = start + length;
      if (end > dayEnd) break;
      if (start < earliest || overlaps(start, end, busy)) continue;
      slots.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
    }
    return { date, slots };
  });
}

/** Whether a chosen start is one `freeSlots` offers for these days (the server checks the pick). */
export function isOfferedSlot(days: SlotDay[], start: string): FreeSlot | null {
  for (const day of days) for (const slot of day.slots) if (slot.start === start) return slot;
  return null;
}

const EMAIL_PATTERN = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;

/**
 * The extra guests (anyone typed): addresses separated by
 * commas, spaces or new lines, trimmed, lower case, each once, at most
 * `MAX_GUESTS`. Leaves out the lead's own address and the organizer's (they
 * are on the invite anyway). An address that isn't one is an error, named.
 */
export function parseGuests(
  input: unknown,
  { leadEmail, organizerEmail }: { leadEmail?: string | null; organizerEmail?: string | null } = {},
): { ok: true; guests: string[] } | { ok: false; error: string } {
  const parts = Array.isArray(input)
    ? input.filter((v): v is string => typeof v === "string")
    : typeof input === "string"
      ? input.split(/[\s,;]+/)
      : [];
  const skip = new Set([leadEmail, organizerEmail].map((e) => (e ?? "").trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  for (const raw of parts) {
    const email = raw.trim().toLowerCase();
    if (!email) continue;
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) return { ok: false, error: `“${raw.trim().slice(0, 80)}” isn't an email address.` };
    if (skip.has(email) || out.includes(email)) continue;
    out.push(email);
  }
  if (out.length > MAX_GUESTS) return { ok: false, error: `Add up to ${MAX_GUESTS} guests.` };
  return { ok: true, guests: out };
}

/** Rule 2: the organization in the title. */
export function meetingTitle(organizationName: string): string {
  return `ProperlyPR meeting with ${organizationName.trim()}`.slice(0, 250);
}

/**
 * The event's description: what it is, and (rule 2) the CRM link to the
 * lead. Signed by ProperlyPR, never by the rep (docs/done/follow-up.md 9b):
 * no rep name or phone here; the company phone when one is set.
 */
export function meetingDescription(input: { organizationName: string; crmLink: string | null; companyPhone: string | null }): string {
  const lines = [`A meeting between ${input.organizationName.trim()} and ProperlyPR.`, "Join with the Google Meet link on this invite."];
  if (input.companyPhone) lines.push(`ProperlyPR ${input.companyPhone}`);
  if (input.crmLink) lines.push("", `CRM record (ProperlyPR team only): ${input.crmLink}`);
  return lines.join("\n");
}

export const MEETING_OUTCOME_LABELS = {
  held: "Held",
  no_show: "No-show",
  rescheduled: "Rescheduled",
} as const;

export type MeetingOutcome = keyof typeof MEETING_OUTCOME_LABELS;

export function isMeetingOutcome(value: unknown): value is MeetingOutcome {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MEETING_OUTCOME_LABELS, value);
}

export const LEAD_RESPONSE_LABELS: Record<string, string> = {
  accepted: "accepted the invite",
  declined: "declined the invite",
  tentative: "said maybe",
  needsAction: "hasn't answered the invite yet",
};

/** A meeting as the record, Today and the Meetings page show it. */
export interface MeetingView {
  id: string;
  leadId: string;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  /** For the lead's zone (`meetingZone`). */
  mailingAddress: string | null;
  phone: string | null;
  /** Who booked it (the booking credit). */
  organizerId: string | null;
  /**
   * The booker's name. If they were removed: for a meeting on a rep's own
   * calendar, that calendar's address (the rep's); for a company-calendar
   * meeting, "someone no longer in the CRM" (never the company account).
   */
  organizerName: string;
  /** The Google account whose calendar holds the event (since 3.19a the company calendar's). */
  calendarEmail: string;
  /**
   * Unit 3.19a (company-calendar.md 4): the event is on a calendar the CRM
   * no longer reads or changes: a rep's own (booked before 3.19a), or a
   * company calendar account that has since been replaced.
   */
  noLongerSynced: boolean;
  startsAt: string;
  endsAt: string;
  meetLink: string | null;
  htmlLink: string | null;
  leadEmail: string;
  guests: string[];
  leadResponse: string | null;
  status: "scheduled" | "cancelled";
  cancelledAt: string | null;
  cancelledBy: "crm" | "google" | null;
  cancelledByName: string | null;
  /** Cancelled in Google Calendar and nobody has said what to log yet (rule 3: the CRM asks). */
  cancelQuestionOpen: boolean;
  outcome: MeetingOutcome | null;
  outcomeAt: string | null;
  outcomeByName: string | null;
  /** The lead's status now (the cancellation question shows it). */
  leadStatus: LeadStatus;
  /**
   * Reschedule and Cancel: anyone who may change the lead (its rep or an
   * admin), before it ends. A meeting no longer synced can only be marked
   * cancelled in the CRM (its event is left as it is), not moved.
   */
  canChange: boolean;
  /** Log the outcome: anyone who may change the lead, once it has started, while not cancelled. */
  canLogOutcome: boolean;
  /** Answer the cancellation: anyone who may change the lead. */
  canAnswer: boolean;
}

/** The record's Meetings section: the lead's meetings and whether this person can book one. */
/**
 * Run 3 (R04; company-calendar.md 2): an agreed meeting time with no meeting
 * on the company calendar yet (status Meeting booked with its agreed time,
 * and no scheduled meeting at that time): "pending" until its invite is sent,
 * then it is a meeting (confirmed). Once its start has passed without an
 * invite it is a missed invitation, to verify or reschedule.
 */
export interface PendingSlotView {
  leadId: string;
  organizationName: string;
  personName: string | null;
  mailingAddress: string | null;
  phone: string | null;
  /** The agreed start (ISO). */
  startsAt: string;
  /** The invite step's effective deadline (ISO), while it is open. */
  inviteDueAt: string | null;
  /** R04: the start had passed when the server read it (a missed invitation); the card's clock takes over after. */
  started: boolean;
  /** The booking credit: who agreed it (the rep whose Meeting booked started the follow-up). */
  agreedByName: string | null;
  /** The lead's rep. */
  ownerName: string | null;
  /**
   * Unit 8.4 (rep-workflow-fixes.md 4): the calendar's evidence for the slot
   * (`none` or `uncertain` here: a confirmed slot is a meeting), the 15-minute
   * policy deadline kept in history beside the effective one above, the
   * company calendar's connection and its account (the configured host), and
   * whether the viewer is an admin (who can reconnect the calendar).
   */
  slot?: SlotCalendar;
  policyDueAt?: string | null;
  calendar?: CalendarConnection;
  hostEmail?: string | null;
  viewerIsAdmin?: boolean;
  /** What the outcome buttons and the repairs need. */
  lead: {
    id: string;
    organizationName: string;
    status: LeadStatus;
    version: number;
    workingEmail: string | null;
    publishedEmailCandidate: string | null;
    phone: string | null;
    mailingAddress: string | null;
    doNotCall: boolean;
    doNotEmail: boolean;
    emailAllowed: "yes" | "no" | "unknown";
    outreachBlock: "do_not_call" | "dnc_phone_review" | null;
    canEdit: boolean;
  };
}

export interface LeadMeetingsView {
  meetings: MeetingView[];
  /** Run 3 (R04): the lead's agreed time still waiting for its invite, or whose invite was missed. */
  pending?: PendingSlotView | null;
  /** Why "Book a meeting" isn't offered, or null when it is. */
  bookBlock: string | null;
  /** The company calendar: connected and working. */
  calendar: "connected" | "not_connected" | "reconnect" | "not_configured";
  /** The viewer is an admin (who can connect the company calendar on Settings). */
  viewerIsAdmin: boolean;
}

/** What the booking panel shows: the days and their free slots, in the lead's zone. */
export interface BookingSlots {
  zone: string;
  zoneKnown: boolean;
  durationMinutes: number;
  days: SlotDay[];
  /** The company calendar's account (the organizer of the meeting). */
  organizerEmail: string;
}

/** "Mon, Jan 5, 10:00 AM CT": an instant in the lead's zone, with a label (ET when unknown). */
export function formatMeetingInZone(instant: string | Date, zone: string, label?: string): string {
  return `${formatWeekdayIn(instant, zone)}, ${formatDayIn(instant, zone)}, ${formatTimeIn(instant, zone)} ${label ?? zoneLabel(zone, instant)}`;
}

/** "Mon, Jan 5, 11:00 AM–11:30 AM ET": a meeting's start and end in a zone, with its label. */
export function formatMeetingRange(start: string | Date, end: string | Date, zone: string, label: string): string {
  return `${formatWeekdayIn(start, zone)}, ${formatDayIn(start, zone)}, ${formatTimeIn(start, zone)}–${formatTimeIn(end, zone)} ${label}`;
}

/**
 * Whether the lead's known zone shows the same wall-clock time as Eastern at
 * that instant (a lead in New York, Miami, Atlanta): then the lead's half
 * adds nothing and is left out.
 */
export function sameAsEastern(instant: string | Date, zone: string): boolean {
  return dateIn(instant, zone) === dateIn(instant, EASTERN) && formatTimeIn(instant, zone) === formatTimeIn(instant, EASTERN);
}

/**
 * For the timeline, US Eastern first (unit 3.15): "Mon, Jan 5, 11:00 AM ET
 * (10:00 AM CT for the lead)"; just the Eastern time when the lead is on
 * Eastern time or their zone isn't known.
 */
export function meetingWhenText(instant: string | Date, lead: { mailingAddress: string | null; phone: string | null }): string {
  const { known } = meetingZone(lead);
  const eastern = formatMeetingInZone(instant, EASTERN, "ET");
  if (!known || sameAsEastern(instant, known.zone)) return eastern;
  const otherDay = dateIn(instant, known.zone) !== dateIn(instant, EASTERN);
  return `${eastern} (${otherDay ? `${formatDayIn(instant, known.zone)}, ` : ""}${formatTimeIn(instant, known.zone)} ${zoneLabel(known.zone, instant)} for the lead)`;
}

/** The statuses the cancellation question offers besides Missed meeting (rule 3; "Cancelled" isn't a status). */
export const CANCEL_KEEP = "keep" as const;

/**
 * Run 3 (R04): a lead moved to Meeting booked with no meeting time (the
 * board's Move to, a bulk change, a JustCall disposition, an Instantly
 * event). An agreed time left from before (a callback's) isn't this
 * meeting's time: it is cleared, and the status row says so, so Meetings,
 * Today, Emails due and the meetings job never read it as the meeting (a
 * pending slot, an invite for the wrong time, a missed invitation).
 * `set` goes into the change; `line` is added to the row's note, or null.
 */
export function clearStaleAgreedTime(toStatus: LeadStatus, agreedTime: Date | null): { set: { agreedTime?: null }; line: string | null } {
  if (toStatus !== "meeting_booked" || !agreedTime) return { set: {}, line: null };
  return {
    set: { agreedTime: null },
    line: `The agreed time saved before (${formatEasternMoment(agreedTime)}) was cleared: Meeting booked was logged without a meeting time.`,
  };
}
