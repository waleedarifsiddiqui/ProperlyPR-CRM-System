"use client";

import { createContext, useContext } from "react";
import { meetingBlockers, meetingStateOf, needsRecovery, type CalendarConnection, type MeetingBlocker, type MeetingStateKey, type SlotCalendar } from "@/lib/meeting-state";
import type { DueLead } from "@/lib/sales-inbox";
import type { LeadStatus } from "@/lib/status-values";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4): the company
 * calendar's connection and whether the viewer is an admin, for the meeting
 * blockers on screens whose rows are lead summaries (Today, Sales inbox). The
 * page (a server component) reads `companyCalendarState` once and wraps its
 * view in `MeetingCalendarProvider`; rows read it with `useLeadMeeting`.
 * Without a provider the calendar is unknown and no calendar blocker shows.
 */

interface MeetingCalendarValue {
  calendar: CalendarConnection | null;
  viewerIsAdmin: boolean;
}

const MeetingCalendarContext = createContext<MeetingCalendarValue>({ calendar: null, viewerIsAdmin: false });

export function MeetingCalendarProvider({
  calendar,
  viewerIsAdmin,
  children,
}: {
  calendar: CalendarConnection | null;
  viewerIsAdmin: boolean;
  children: React.ReactNode;
}) {
  return <MeetingCalendarContext.Provider value={{ calendar, viewerIsAdmin }}>{children}</MeetingCalendarContext.Provider>;
}

export function useMeetingCalendar(): MeetingCalendarValue {
  return useContext(MeetingCalendarContext);
}

type MeetingLead = Pick<DueLead, "outreachBlock" | "doNotCall" | "doNotEmail" | "emailAllowed" | "workingEmail" | "publishedEmailCandidate"> & {
  status: LeadStatus;
  agreedTime: string | null;
  meetingSlot?: SlotCalendar | null;
  canEdit?: boolean;
};

/** A lead row's meeting: its state, whether it needs Verify outcome / Reschedule, and every current blocker. */
export function useLeadMeeting(
  lead: MeetingLead,
  now: Date,
): { state: MeetingStateKey | null; recovery: boolean; blockers: MeetingBlocker[] } {
  const { calendar, viewerIsAdmin } = useMeetingCalendar();
  const state = meetingStateOf({ status: lead.status, agreedTime: lead.agreedTime, slot: lead.meetingSlot, now });
  if (!state || !lead.agreedTime) return { state, recovery: false, blockers: [] };
  return {
    state,
    recovery: needsRecovery(state, lead.agreedTime, now),
    blockers: meetingBlockers({
      state,
      lead: { ...lead, canEdit: lead.canEdit ?? true },
      agreedTime: lead.agreedTime,
      calendar,
      viewerIsAdmin,
      now,
    }),
  };
}
