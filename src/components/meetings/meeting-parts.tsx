"use client";

import { useState, useTransition } from "react";
import { answerCancelledMeetingAction, cancelMeetingAction, logMeetingOutcomeAction } from "@/app/actions/meetings";
import { StatusTag } from "@/components/leads/status";
import { useToast } from "@/components/workspace/toasts";
import { zoneLabel } from "@/lib/lead-zone";
import {
  formatMeetingRange,
  LEAD_RESPONSE_LABELS,
  MEETING_OUTCOME_LABELS,
  meetingZone,
  sameAsEastern,
  type MeetingOutcome,
  type MeetingView,
} from "@/lib/meetings";
import { ALL_STATUSES, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { MeetingStateBadge } from "./meeting-state-badge";
import { EASTERN } from "@/lib/time";

/**
 * Pieces every meetings screen shares (unit 5.6; docs/done/meetings.md 3
 * and 4): the time in US Eastern and the lead's zone (unit 3.15,
 * eastern-times.md 1), the state line, the cancellation question, Cancel and
 * the outcome form. Times are fixed zones (Eastern and the lead's), so the
 * server's HTML and the browser's agree.
 */

/** "Mon, Jan 5, 11:00 AM–11:30 AM ET" over the lead's own time ("… CT for the lead"). */
export function MeetingWhen({ meeting, className = "" }: { meeting: Pick<MeetingView, "startsAt" | "endsAt" | "mailingAddress" | "phone">; className?: string }) {
  const { zone, known } = meetingZone(meeting);
  let forLead = "lead's time unknown";
  if (known) {
    forLead = sameAsEastern(meeting.startsAt, zone)
      ? "same time for the lead"
      : `${formatMeetingRange(meeting.startsAt, meeting.endsAt, zone, zoneLabel(zone, meeting.startsAt))} for the lead`;
  }
  return (
    <span className={`block ${className}`} data-meeting-when>
      <span className="block font-semibold tabular-nums" data-zone-time="et">
        {formatMeetingRange(meeting.startsAt, meeting.endsAt, EASTERN, "ET")}
      </span>
      <span className="block text-sm text-copy tabular-nums" data-zone-time="lead">
        {forLead}
      </span>
    </span>
  );
}

/** "Cancelled in Google Calendar", "No-show (logged by Sehar)", "Lead accepted the invite". */
export function MeetingState({ meeting }: { meeting: MeetingView }) {
  if (meeting.status === "cancelled") {
    return (
      <span className="text-sm font-semibold text-stop" data-meeting-state="cancelled">
        {meeting.cancelledBy === "google" ? "Cancelled in Google Calendar" : `Cancelled${meeting.cancelledByName ? ` by ${meeting.cancelledByName}` : ""}`}
      </span>
    );
  }
  // Unit 8.4 (rep-workflow-fixes.md 4): the calendar confirmation (the shared "Confirmed" chip) and the
  // attendance outcome are shown apart.
  if (meeting.outcome) {
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <MeetingStateBadge state="confirmed" />
        <span className="text-sm font-semibold" data-meeting-state={meeting.outcome}>
          Attendance: {MEETING_OUTCOME_LABELS[meeting.outcome]}
          <span className="font-normal text-copy">{meeting.outcomeByName ? `, logged by ${meeting.outcomeByName}` : ""}</span>
        </span>
      </span>
    );
  }
  const response = meeting.leadResponse ? LEAD_RESPONSE_LABELS[meeting.leadResponse] : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-copy" data-meeting-state="scheduled">
      {/* Run 3 (R04): a meeting on the company calendar is confirmed (its invite went); an agreed time without one is pending. */}
      <span data-meeting-confirmed>
        <MeetingStateBadge state="confirmed" />
      </span>
      <span>{response ? `Invite sent; the lead ${response}.` : "Invite sent."} Attendance: not logged yet.</span>
    </span>
  );
}

type Answer = "missed_meeting" | "keep" | "other";

/**
 * What to log for a cancelled meeting (rule 3): Missed meeting, keep the
 * status, or another status. "Cancelled" isn't one of the CRM's statuses, so
 * it isn't offered; Meeting booked isn't either (book a new time instead).
 */
function AnswerChoices({
  name,
  current,
  answer,
  onAnswer,
  other,
  onOther,
}: {
  name: string;
  current: LeadStatus;
  answer: Answer;
  onAnswer: (a: Answer) => void;
  other: LeadStatus;
  onOther: (s: LeadStatus) => void;
}) {
  const choices = ALL_STATUSES.filter((s) => s !== "meeting_booked" && s !== "missed_meeting");
  return (
    <fieldset className="mt-2 min-w-0">
      <legend className="text-sm font-semibold">What should the CRM log?</legend>
      <label className="mt-1 flex min-h-10 items-center gap-2 text-[0.9375rem]">
        <input type="radio" name={name} checked={answer === "missed_meeting"} onChange={() => onAnswer("missed_meeting")} className="size-4" />
        <span>
          <StatusTag status="missed_meeting" className="font-semibold" /> <span className="text-copy">(starts its follow-up)</span>
        </span>
      </label>
      <label className="flex min-h-10 items-center gap-2 text-[0.9375rem]">
        <input type="radio" name={name} checked={answer === "keep"} onChange={() => onAnswer("keep")} className="size-4" />
        <span>
          Keep <StatusTag status={current} className="font-semibold" />
        </span>
      </label>
      <label className="flex min-h-10 flex-wrap items-center gap-2 text-[0.9375rem]">
        <input type="radio" name={name} checked={answer === "other"} onChange={() => onAnswer("other")} className="size-4" />
        <span>Another status</span>
        <select
          aria-label="Another status"
          value={other}
          onChange={(e) => {
            onOther(e.target.value as LeadStatus);
            onAnswer("other");
          }}
          className="min-h-10 max-w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-sm"
        >
          {choices.map((s) => (
            <option key={s} value={s}>
              {statusLabel(s)}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

function answerValue(answer: Answer, other: LeadStatus): string {
  return answer === "other" ? other : answer;
}

const noteBox = "mt-2 block w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 py-2 text-[0.9375rem]";
const primary = "min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-60";
const quiet = "min-h-11 rounded-chip px-3 text-sm font-semibold hover:bg-wash";

/**
 * Cancel from the CRM (the lead's rep or an admin): Google removes the event
 * from the company calendar and tells the guests; the rep says what to log.
 * A meeting no longer synced (unit 3.19a, booked on a rep's own calendar) is
 * only marked cancelled in the CRM; its event is left as it is.
 */
export function CancelMeetingForm({ meeting, onDone }: { meeting: MeetingView; onDone: () => void }) {
  const [answer, setAnswer] = useState<Answer>("keep");
  const [other, setOther] = useState<LeadStatus>("interested");
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const toast = useToast();
  const submit = () =>
    start(async () => {
      const result = await cancelMeetingAction(meeting.id, answerValue(answer, other), note).catch(() => ({
        ok: false as const,
        error: "The meeting wasn't cancelled. Check your connection and try again.",
      }));
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({
        message: meeting.noLongerSynced
          ? `Meeting marked cancelled in the CRM. Remove it from ${meeting.calendarEmail}'s Google Calendar if it is still there.`
          : "Meeting cancelled. Google Calendar removed it.",
      });
      onDone();
    });
  return (
    <div role="group" aria-label="Cancel this meeting" className="mt-3 rounded-chip bg-pad p-3" data-meeting-cancel-form>
      <p className="text-sm wrap-break-word">
        {meeting.noLongerSynced
          ? `The CRM marks it cancelled. It no longer changes ${meeting.calendarEmail}'s Google Calendar, so the event there stays and nobody is told: remove it there and tell the guests yourself.`
          : "Google Calendar removes the event and tells the guests the meeting is off."}
      </p>
      <AnswerChoices name={`cancel-${meeting.id}`} current={meeting.leadStatus} answer={answer} onAnswer={setAnswer} other={other} onOther={setOther} />
      <label className="mt-2 block text-sm font-semibold">
        Note (optional)
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000} className={noteBox} />
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={submit} disabled={pending} className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {pending ? "Cancelling…" : "Cancel meeting"}
        </button>
        <button type="button" onClick={onDone} disabled={pending} className={quiet}>
          Keep the meeting
        </button>
      </div>
    </div>
  );
}

/** Rule 3: a meeting cancelled in Google Calendar. The CRM changed nothing; it asks what to log. */
export function CancelledQuestion({ meeting }: { meeting: MeetingView }) {
  const [answer, setAnswer] = useState<Answer>("missed_meeting");
  const [other, setOther] = useState<LeadStatus>("interested");
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const toast = useToast();
  if (!meeting.cancelQuestionOpen) return null;
  if (!meeting.canAnswer) {
    return <p className="mt-2 text-sm text-copy">Waiting for the lead&apos;s rep or an admin to say what to log.</p>;
  }
  const submit = () =>
    start(async () => {
      const result = await answerCancelledMeetingAction(meeting.id, answerValue(answer, other), note).catch(() => ({
        ok: false as const,
        error: "Your answer wasn't saved. Check your connection and try again.",
      }));
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: "Saved." });
    });
  return (
    <div role="group" aria-label="This meeting was cancelled in Google Calendar" className="mt-3 rounded-chip bg-slip-wash p-3" data-meeting-question>
      <p className="text-sm">
        <span className="font-semibold">This meeting was cancelled in Google Calendar.</span> The status is still{" "}
        <StatusTag status={meeting.leadStatus} className="font-semibold" />: the CRM doesn&apos;t change it on its own.
      </p>
      <AnswerChoices name={`answer-${meeting.id}`} current={meeting.leadStatus} answer={answer} onAnswer={setAnswer} other={other} onOther={setOther} />
      <label className="mt-2 block text-sm font-semibold">
        Note (optional)
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000} className={noteBox} />
      </label>
      <button type="button" onClick={submit} disabled={pending} className={`mt-2 ${primary}`}>
        {pending ? "Saving…" : "Save answer"}
      </button>
    </div>
  );
}

/** Rule 4: how the meeting went, once it has started. */
export function OutcomeForm({ meeting, onDone }: { meeting: MeetingView; onDone?: () => void }) {
  const [outcome, setOutcome] = useState<MeetingOutcome | null>(meeting.outcome);
  const [missed, setMissed] = useState(true);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const toast = useToast();
  const submit = () => {
    if (!outcome) return;
    start(async () => {
      const result = await logMeetingOutcomeAction(meeting.id, { outcome, note, missedMeeting: outcome === "no_show" && missed }).catch(() => ({
        ok: false as const,
        error: "The outcome wasn't saved. Check your connection and try again.",
      }));
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: `Logged: ${MEETING_OUTCOME_LABELS[outcome]}.` });
      onDone?.();
    });
  };
  return (
    <div role="group" aria-label="How did the meeting go?" className="mt-3 rounded-chip bg-pad p-3" data-meeting-outcome-form>
      <p className="text-sm font-semibold">{meeting.outcome ? "Change how it went" : "How did it go?"}</p>
      <div className="mt-1 flex flex-wrap gap-2">
        {(Object.keys(MEETING_OUTCOME_LABELS) as MeetingOutcome[]).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={outcome === key}
            onClick={() => setOutcome(key)}
            className={`min-h-10 rounded-chip border px-3 text-sm font-semibold ${
              outcome === key ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet hover:border-copy"
            }`}
          >
            {MEETING_OUTCOME_LABELS[key]}
          </button>
        ))}
      </div>
      {outcome === "no_show" ? (
        <label className="mt-2 flex min-h-10 items-center gap-2 text-sm">
          <input type="checkbox" checked={missed} onChange={(e) => setMissed(e.target.checked)} className="size-4" />
          <span>
            Also log <StatusTag status="missed_meeting" className="font-semibold" /> (starts its follow-up)
          </span>
        </label>
      ) : null}
      {outcome === "rescheduled" ? (
        <p className="mt-2 text-sm text-copy">Then book the new time with “Book a meeting” once this meeting&apos;s time is over.</p>
      ) : null}
      <label className="mt-2 block text-sm font-semibold">
        Note (optional)
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000} className={noteBox} />
      </label>
      <button type="button" onClick={submit} disabled={pending || !outcome} className={`mt-2 ${primary}`}>
        {pending ? "Saving…" : "Save outcome"}
      </button>
    </div>
  );
}
