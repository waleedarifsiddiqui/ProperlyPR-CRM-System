"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { BookingSlots, CompanyCalendarView, MeetingView } from "@/lib/meetings";
import { disconnectCompanyCalendar, getCompanyCalendar } from "@/server/calendar-connect";
import { isExpectedError } from "@/server/errors";
import { GoogleApiError } from "@/server/google-api";
import { CalendarUncertainError } from "@/server/meeting-calendar-write";
import {
  answerCancelledMeeting,
  bookMeeting,
  cancelMeeting,
  getBookingSlots,
  logMeetingOutcome,
  rescheduleMeeting,
  sendMeetingInvite,
} from "@/server/meetings";

/**
 * Server Actions for meetings (unit 5.6; docs/done/meetings.md). Thin
 * wrappers: every server function runs `requireUser()` and its own checks
 * (who may book, change or answer; every email refusal for the lead). A
 * Google Calendar error's message is safe to show (it never carries a token).
 */

async function run<T>(work: () => Promise<T>, failed: string, { refreshPage = true } = {}): Promise<ActionResult<T>> {
  try {
    const data = await work();
    if (refreshPage) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    // Unit 8.4: Google didn't confirm the write: the screens show the meeting as Needs verification now.
    if (error instanceof CalendarUncertainError) refresh();
    if (isExpectedError(error)) return { ok: false, error: error.message };
    if (error instanceof GoogleApiError) return { ok: false, error: error.message };
    console.error("Meetings action failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: failed };
  }
}

/** The booking panel's free slots (or, with `meetingId`, for moving that meeting). */
export async function bookingSlotsAction(
  leadId: string,
  input: { durationMinutes?: number; meetingId?: string | null },
): Promise<ActionResult<BookingSlots>> {
  return run(() => getBookingSlots(leadId, input), "The company calendar's free times couldn't be read. Try again in a moment.", { refreshPage: false });
}

export async function bookMeetingAction(
  leadId: string,
  input: { start: string; durationMinutes: number; guests: string[] },
): Promise<ActionResult<MeetingView>> {
  return run(() => bookMeeting(leadId, input), "The meeting wasn't booked. Try again in a moment.");
}

/**
 * Run 3 (R04, R05; company-calendar.md 2): Prepare invite → Send invite, the calendar invite for the lead's
 * agreed meeting time. The server rechecks the contact stop, the address and the meeting's start.
 */
export async function sendMeetingInviteAction(leadId: string, input: { durationMinutes: number }): Promise<ActionResult<{ meeting: MeetingView; already: boolean }>> {
  return run(async () => {
    const sent = await sendMeetingInvite(leadId, input);
    return { meeting: sent.meeting, already: sent.already };
  }, "The invite wasn't sent. Try again in a moment.");
}

export async function rescheduleMeetingAction(meetingId: string, start: string): Promise<ActionResult<MeetingView>> {
  return run(() => rescheduleMeeting(meetingId, { start }), "The meeting wasn't moved. Try again in a moment.");
}

export async function cancelMeetingAction(meetingId: string, answer: string, note: string): Promise<ActionResult<null>> {
  return run(async () => {
    await cancelMeeting(meetingId, { answer, note });
    return null;
  }, "The meeting wasn't cancelled. Try again in a moment.");
}

export async function answerCancelledMeetingAction(meetingId: string, answer: string, note: string): Promise<ActionResult<null>> {
  return run(async () => {
    await answerCancelledMeeting(meetingId, { answer, note });
    return null;
  }, "Your answer wasn't saved. Try again in a moment.");
}

export async function logMeetingOutcomeAction(
  meetingId: string,
  input: { outcome: string; note: string; missedMeeting: boolean },
): Promise<ActionResult<null>> {
  return run(async () => {
    await logMeetingOutcome(meetingId, input);
    return null;
  }, "The outcome wasn't saved. Try again in a moment.");
}

/** Settings' "Company meetings calendar" card (admins; the server function runs `requireAdmin()`), read again after the connect trip. */
export async function companyCalendarAction(): Promise<ActionResult<CompanyCalendarView>> {
  return run(() => getCompanyCalendar(), "The company calendar's connection couldn't be read.", { refreshPage: false });
}

/** Admins (`requireAdmin()` in the server function). */
export async function disconnectCompanyCalendarAction(): Promise<ActionResult<{ wasConnected: boolean; revoked: boolean; kept: boolean }>> {
  return run(() => disconnectCompanyCalendar(), "The company calendar wasn't disconnected. Try again in a moment.");
}
