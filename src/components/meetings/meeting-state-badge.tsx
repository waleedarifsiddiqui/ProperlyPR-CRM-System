"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { verifyMeetingCalendarAction } from "@/app/actions/meeting-state";
import { AddEmailButton } from "@/components/email/email-repair";
import { useNow } from "@/components/time/use-now";
import { useToast } from "@/components/workspace/toasts";
import type { MeetingOutcome } from "@/lib/meetings";
import { MEETING_OUTCOME_LABELS } from "@/lib/meetings";
import {
  calendarConfirmationText,
  MEETING_STATE_EXPLAINED,
  MEETING_STATE_LABELS,
  meetingHostLine,
  meetingStateOf,
  type MeetingBlocker,
  type MeetingStateKey,
  type SlotCalendar,
} from "@/lib/meeting-state";
import type { LeadStatus } from "@/lib/status-values";
import { formatEasternMoment } from "@/lib/time";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4): the ONE part every
 * screen shows a booked meeting's state with (Today, Organizations,
 * Interested Leads, Meetings, Sales inbox, the lead panel), beside the sales
 * status Meeting booked, which stays as it is. The state comes from
 * `meetingStateOf` (src/lib/meeting-state.ts); nothing here decides it.
 *
 * - `MeetingStateBadge`: the label chip ("Time agreed · Invite pending",
 *   "Confirmed", "Needs verification", "Missed invitation").
 * - `LeadMeetingState`: the chip for a lead summary (status, agreed time and
 *   the calendar's evidence `meetingSlot`), on the browser's clock.
 * - `MeetingFacts`: the appointment time, the invite's effective deadline
 *   with the 15-minute policy deadline kept beside it, the calendar
 *   confirmation and the attendance outcome, each on its own line.
 * - `MeetingBlockers`: every current blocker together, each with its repair
 *   (the address, or the company calendar: Settings for an admin, "ask an
 *   admin" for a rep).
 * - `MeetingHost`: the configured host and the booking credit.
 * - `CheckCalendarButton`: reads the meeting back from Google Calendar when
 *   it needs verification.
 */

const CHIP: Record<MeetingStateKey, string> = {
  invite_pending: "border-ruling bg-pad text-carbon",
  confirmed: "border-carbon bg-sheet text-carbon",
  needs_verification: "border-stop bg-stop-wash text-stop",
  missed_invitation: "border-stop text-stop",
};

export function MeetingStateBadge({ state, className = "" }: { state: MeetingStateKey; className?: string }) {
  return (
    <span
      className={`inline-flex max-w-full items-center rounded-chip border px-2 py-0.5 text-sm font-semibold wrap-break-word ${CHIP[state]} ${className}`}
      data-meeting-state-label={state}
      title={MEETING_STATE_EXPLAINED[state]}
    >
      {MEETING_STATE_LABELS[state]}
    </span>
  );
}

type StateLead = { status: LeadStatus; agreedTime: string | null; meetingSlot?: SlotCalendar | null };

/**
 * The state chip for a lead (a list row, Today, the panel). Renders nothing
 * for a lead with no meeting slot (so a long list runs no clock for those).
 * Before hydration (no browser clock yet) it shows only the states that
 * don't depend on the time, unless the page passes its own server time (`now`).
 */
export function LeadMeetingState({ lead, now = null, className = "" }: { lead: StateLead; now?: Date | null; className?: string }) {
  if (!lead.meetingSlot || lead.status !== "meeting_booked") return null;
  return <LeadMeetingStateOnClock lead={lead} now={now} className={className} />;
}

function LeadMeetingStateOnClock({ lead, now, className }: { lead: StateLead; now: Date | null; className: string }) {
  const clock = useNow();
  const at = clock !== null ? new Date(clock) : now;
  if (!at && lead.meetingSlot === "none") return null;
  const state = meetingStateOf({ status: lead.status, agreedTime: lead.agreedTime, slot: lead.meetingSlot, now: at ?? new Date(0) });
  return state ? <MeetingStateBadge state={state} className={className} /> : null;
}

/** The four facts apart: appointment, invite deadline (effective, policy in history), calendar, attendance. */
export function MeetingFacts({
  appointmentAt,
  inviteDueAt,
  policyDueAt,
  slot,
  attendance = null,
  now,
}: {
  appointmentAt: string;
  inviteDueAt: string | null;
  policyDueAt: string | null;
  slot: SlotCalendar | null;
  attendance?: MeetingOutcome | null;
  now: Date | null;
}) {
  const late = inviteDueAt && now ? new Date(inviteDueAt).getTime() < now.getTime() : false;
  const policyDiffers = policyDueAt && inviteDueAt && Date.parse(policyDueAt) !== Date.parse(inviteDueAt);
  return (
    <dl className="mt-1 grid grid-cols-1 gap-x-3 gap-y-0.5 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]" data-meeting-facts>
      <dt className="font-semibold">Appointment</dt>
      <dd className="wrap-break-word tabular-nums" data-meeting-fact="appointment">
        {formatEasternMoment(appointmentAt)}
      </dd>
      <dt className="font-semibold">Invite due</dt>
      <dd className="wrap-break-word tabular-nums" data-meeting-fact="invite-due">
        {inviteDueAt ? (
          <>
            <span className={late ? "font-semibold text-stop" : ""} data-effective-due={inviteDueAt}>
              {formatEasternMoment(inviteDueAt)}
            </span>
            {policyDiffers ? (
              <span className="text-copy" data-policy-due={policyDueAt}>
                {" "}
                (the meeting&apos;s start; the 15-minute policy deadline, {formatEasternMoment(policyDueAt)}, is kept in history)
              </span>
            ) : null}
          </>
        ) : policyDueAt ? (
          <span className="text-copy" data-policy-due={policyDueAt}>
            No open invite step (policy deadline was {formatEasternMoment(policyDueAt)})
          </span>
        ) : (
          <span className="text-copy">No open invite step</span>
        )}
      </dd>
      <dt className="font-semibold">Calendar</dt>
      <dd className="wrap-break-word" data-meeting-fact="calendar">
        {calendarConfirmationText(slot, now ?? new Date(0), appointmentAt)}
      </dd>
      <dt className="font-semibold">Attendance</dt>
      <dd className="wrap-break-word" data-meeting-fact="attendance">
        {attendance ? MEETING_OUTCOME_LABELS[attendance] : "Not logged (nothing is assumed)"}
      </dd>
    </dl>
  );
}

type RepairLead = Parameters<typeof AddEmailButton>[0]["lead"];

/** Every current blocker together, strongest first, each with what fixes it from here. */
export function MeetingBlockers({
  blockers,
  lead,
  addressButton = true,
}: {
  blockers: MeetingBlocker[];
  lead: RepairLead;
  /** False where the row already has its own Add email (Today's Email button). */
  addressButton?: boolean;
}) {
  if (blockers.length === 0) return null;
  const addressRepair = addressButton && blockers.some((b) => b.repair === "add_email" || b.repair === "confirm_address");
  return (
    <div className="mt-1" data-meeting-blockers={blockers.length}>
      <p className="text-sm font-semibold text-stop">
        {blockers.length === 1 ? "1 blocker" : `${blockers.length} blockers`} before the invite can go:
      </p>
      <ul className="mt-0.5 list-disc pl-5 text-sm">
        {blockers.map((b) => (
          <li key={`${b.kind}:${b.code}`} className="wrap-break-word" data-meeting-blocker={b.code} data-meeting-blocker-kind={b.kind}>
            {b.text}{" "}
            {b.repair === "connect_calendar" ? (
              <Link href="/settings" className="font-semibold text-carbon underline underline-offset-2" data-calendar-repair="settings">
                Connect on Settings
              </Link>
) : null}
          </li>
        ))}
      </ul>
      {addressRepair ? (
        <div className="mt-1.5">
          <AddEmailButton lead={lead} />
        </div>
      ) : null}
    </div>
  );
}

/** The configured host (the company calendar's account) and who keeps the booking credit. */
export function MeetingHost({ hostEmail, creditName, ownerName = null }: { hostEmail: string | null; creditName: string | null; ownerName?: string | null }) {
  return (
    <p className="mt-1 text-sm wrap-break-word text-copy" data-meeting-host>
      {meetingHostLine({ hostEmail, creditName, ownerName })}.
    </p>
  );
}

/** Needs verification: read the meeting back from Google Calendar (nothing is sent). */
export function CheckCalendarButton({ leadId }: { leadId: string }) {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const toast = useToast();
  return (
    <div data-check-calendar>
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const result = await verifyMeetingCalendarAction(leadId);
            const text = result.ok ? result.data.message : result.error;
            setMessage(text);
            toast({ message: text, ...(result.ok && result.data.result !== "uncertain" ? {} : { tone: "error" as const }) });
          })
        }
        className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        data-check-calendar-button
      >
        {pending ? "Checking…" : "Check the calendar"}
      </button>
      {message ? (
        <p className="mt-1 text-sm text-copy" role="status">
          {message}
        </p>
      ) : null}
    </div>
  );
}
