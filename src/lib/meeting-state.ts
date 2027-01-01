import { COMPANY_CALENDAR_HINT } from "./meetings";
import { dueBlocker, dueBlockerText, type DueBlocker, type DueLead } from "./sales-inbox";
import { SHARED_SENDER_EMAIL, SHARED_SENDER_NAME } from "./shared-sender";
import type { LeadStatus } from "./status-values";

/**
 * Unit 8.4 (done rules docs/done/rep-workflow-fixes.md section 4, "Match
 * meeting labels, deadlines and recovery to calendar reality"): a booked
 * meeting's calendar state, derived in ONE place and shown by one shared part
 * (src/components/meetings/meeting-state-badge.tsx) on Today, Organizations,
 * Interested Leads, Meetings, Sales inbox and the lead panel.
 *
 * Meeting booked stays the sales status (reporting counts it as before); the
 * state is the meeting's, shown beside it:
 *
 * - **Time agreed · Invite pending**: status Meeting booked with its agreed
 *   time, nothing on the company calendar at that slot yet, the start still
 *   ahead. The invite is owed (its deadline is the earlier of the 15-minute
 *   policy deadline and the start, R04).
 * - **Confirmed**: a meeting is on the company calendar at exactly the agreed
 *   slot (the `meetings` row the CRM wrote from Google's answer for that
 *   lead and that start). Nothing else confirms it.
 * - **Needs verification**: the CRM asked Google Calendar to create the event
 *   and didn't learn whether it did (a timeout, a dropped connection, a 5xx,
 *   and the read-back failed too). Nothing is sent again until the CRM has
 *   reconciled with Google (src/server/meeting-calendar-write.ts).
 * - **Missed invitation**: the start came with nothing on the calendar. No
 *   invite can go; the rep verifies the outcome or reschedules. No no-show is
 *   inferred.
 *
 * Browser-safe: no I/O. The server's SQL for the calendar evidence is
 * `slotCalendarSql` in src/server/meeting-state.ts.
 */

export const MEETING_STATES = ["invite_pending", "confirmed", "needs_verification", "missed_invitation"] as const;
export type MeetingStateKey = (typeof MEETING_STATES)[number];

export const MEETING_STATE_LABELS: Record<MeetingStateKey, string> = {
  invite_pending: "Time agreed · Invite pending",
  confirmed: "Confirmed",
  needs_verification: "Needs verification",
  missed_invitation: "Missed invitation",
};

/** One line on what the state means for the rep. */
export const MEETING_STATE_EXPLAINED: Record<MeetingStateKey, string> = {
  invite_pending: "The time is agreed with the lead, but it isn't on the company calendar yet, so no invite has gone.",
  confirmed: "It is on the company calendar at the agreed time, and Google Calendar sent the invite.",
  needs_verification:
    "The CRM asked Google Calendar for the event but didn't hear whether it was made. Nothing is sent again until that is checked.",
  missed_invitation: "The meeting started before an invite went out. No invite can go now: verify how it went, or reschedule.",
};

/**
 * What the company calendar says about the lead's agreed slot (the server's
 * evidence, read with every lead summary):
 * - `confirmed`: a scheduled meeting is on it at the agreed start;
 * - `cancelled`: the meeting at that start was cancelled (no state: Meetings shows the cancellation);
 * - `uncertain`: a create request for this slot got no clear answer and hasn't been reconciled;
 * - `none`: nothing at that slot;
 * - `stale`: the agreed time is older than the lead's latest Meeting booked follow-up (a time left from before; no slot).
 */
export const SLOT_CALENDAR_VALUES = ["confirmed", "cancelled", "uncertain", "none", "stale"] as const;
export type SlotCalendar = (typeof SLOT_CALENDAR_VALUES)[number];

export function isSlotCalendar(value: unknown): value is SlotCalendar {
  return typeof value === "string" && (SLOT_CALENDAR_VALUES as readonly string[]).includes(value);
}

function ms(instant: string | Date): number {
  return instant instanceof Date ? instant.getTime() : Date.parse(instant);
}

/** R04: at or after the start (a start at exactly now has started). */
export function meetingStarted(agreedTime: string | Date, now: Date): boolean {
  return ms(agreedTime) <= now.getTime();
}

/** The meeting's state, or null when the lead has no meeting slot to label. */
export function meetingStateOf(input: {
  status: LeadStatus | string;
  agreedTime: string | Date | null;
  slot: SlotCalendar | null | undefined;
  now: Date;
}): MeetingStateKey | null {
  if (input.status !== "meeting_booked" || !input.agreedTime || !input.slot) return null;
  switch (input.slot) {
    case "confirmed":
      return "confirmed";
    case "uncertain":
      return "needs_verification";
    case "cancelled":
    case "stale":
      return null;
    case "none":
      return meetingStarted(input.agreedTime, input.now) ? "missed_invitation" : "invite_pending";
  }
}

/**
 * R04 and section 4: an unconfirmed meeting whose start has passed (a missed
 * invitation, or one still waiting for verification) offers Verify outcome
 * and Reschedule, never a send and never the generic call outcomes.
 */
export function needsRecovery(state: MeetingStateKey | null, agreedTime: string | Date | null, now: Date): boolean {
  if (state === "missed_invitation") return true;
  return state === "needs_verification" && agreedTime !== null && meetingStarted(agreedTime, now);
}

/** The company calendar's connection, as `companyCalendarState` (src/server/calendar-connect.ts) reads it. */
export type CalendarConnection = "connected" | "not_connected" | "reconnect" | "not_configured";

export function isCalendarConnection(value: unknown): value is CalendarConnection {
  return value === "connected" || value === "not_connected" || value === "reconnect" || value === "not_configured";
}

/** What repairs a blocker from the screen it is on. */
export type MeetingRepair = "add_email" | "confirm_address" | "connect_calendar" | "admin_connects_calendar" | null;

export interface MeetingBlocker {
  kind: "email" | "calendar";
  code: DueBlocker | Exclude<CalendarConnection, "connected">;
  text: string;
  repair: MeetingRepair;
}

const PERMISSION_BLOCKERS: readonly DueBlocker[] = ["contact_stop", "do_not_email", "email_not_allowed"];

const CALENDAR_BLOCKER_TEXT: Record<Exclude<CalendarConnection, "connected">, { admin: string; rep: string }> = {
  not_connected: {
    admin: "Company calendar not connected: the invite can't be put on it. Connect it on Settings.",
    rep: "Company calendar not connected: the invite can't be put on it. Only an admin can connect it (Settings); ask one.",
  },
  reconnect: {
    admin: "Company calendar disconnected: Google no longer lets the CRM use it. Connect it again on Settings.",
    rep: "Company calendar disconnected: Google no longer lets the CRM use it. Only an admin can reconnect it (Settings); ask one.",
  },
  not_configured: {
    admin: "Google isn't set up on this server, so no invite can go from the CRM.",
    rep: "Google isn't set up on this server, so no invite can go from the CRM. Ask an admin.",
  },
};

type BlockerLead = Pick<DueLead, "outreachBlock" | "doNotCall" | "doNotEmail" | "emailAllowed" | "workingEmail" | "publishedEmailCandidate" | "canEdit">;

/**
 * Every current blocker on the meeting's invite, together (section 4: "Show
 * all current blockers together"): the strongest email restriction first (as
 * the server refuses, `dueBlocker`; unit 8.3 owns those words), then a
 * missing or unconfirmed address when a restriction comes before it (adding
 * an address never grants permission), then the company calendar when it
 * isn't connected. Only while the invite is still owed (pending, or waiting
 * for verification before the start); a confirmed meeting or a passed start
 * has none (the actions are Verify outcome and Reschedule).
 */
export function meetingBlockers(input: {
  state: MeetingStateKey | null;
  lead: BlockerLead;
  agreedTime: string;
  calendar: CalendarConnection | null;
  viewerIsAdmin: boolean;
  now: Date;
}): MeetingBlocker[] {
  const { state, lead, agreedTime, calendar, viewerIsAdmin, now } = input;
  if (state !== "invite_pending" && state !== "needs_verification") return [];
  if (meetingStarted(agreedTime, now)) return [];
  const out: MeetingBlocker[] = [];
  if (state === "invite_pending") {
    const first = dueBlocker(lead, "invitation", agreedTime, now);
    if (first) {
      out.push({
        kind: "email",
        code: first,
        text: dueBlockerText(first, lead, "invitation"),
        repair: first === "no_email" ? "add_email" : first === "published_only" ? "confirm_address" : null,
      });
      if (PERMISSION_BLOCKERS.includes(first) && !lead.workingEmail?.trim()) {
        const address: DueBlocker = lead.publishedEmailCandidate?.trim() ? "published_only" : "no_email";
        out.push({
          kind: "email",
          code: address,
          text: dueBlockerText(address, lead, "invitation"),
          repair: address === "no_email" ? "add_email" : "confirm_address",
        });
      }
    }
  }
  if (calendar && calendar !== "connected" && lead.canEdit) {
    out.push({
      kind: "calendar",
      code: calendar,
      text: CALENDAR_BLOCKER_TEXT[calendar][viewerIsAdmin ? "admin" : "rep"],
      repair: calendar === "not_configured" ? null : viewerIsAdmin ? "connect_calendar" : "admin_connects_calendar",
    });
  }
  return out;
}

/**
 * The configured host (the company calendar's account: every meeting is
 * created there with it as organizer, company-calendar.md 1) and the booking
 * credit (the rep who agreed it, R04): "Host: Hunza Khan (hunza.k@…, company
 * calendar) · Booked by Sehar".
 */
export function meetingHostLine(input: { hostEmail: string | null; creditName: string | null; ownerName?: string | null }): string {
  const email = (input.hostEmail ?? COMPANY_CALENDAR_HINT).toLowerCase();
  const host = email === SHARED_SENDER_EMAIL ? `${SHARED_SENDER_NAME} (${email}, company calendar)` : `${email} (company calendar)`;
  const parts = [`Host: ${host}`];
  parts.push(input.creditName ? `Booking credit: ${input.creditName}` : "Booking credit: not recorded");
  if (input.ownerName && input.ownerName !== input.creditName) parts.push(`Lead's rep: ${input.ownerName}`);
  return parts.join(" · ");
}

/** The calendar confirmation, in words, apart from the appointment time and the attendance outcome. */
export function calendarConfirmationText(slot: SlotCalendar | null, now: Date, agreedTime: string | Date | null): string {
  switch (slot) {
    case "confirmed":
      return "On the company calendar; invite sent by Google Calendar";
    case "uncertain":
      return "Not known: Google Calendar didn't confirm whether the event was made";
    case "cancelled":
      return "Cancelled on the company calendar";
    default:
      return agreedTime && meetingStarted(agreedTime, now) ? "Never put on the calendar (no invite went)" : "Not on the calendar yet (no invite sent)";
  }
}
