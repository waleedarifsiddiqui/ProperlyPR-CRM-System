"use client";

import { useId } from "react";
import {
  NO_FOLLOW_UP_TEXT,
  PAUSED_FOLLOW_UP_TEXT,
  STOPPED_FOLLOW_UP_TEXT,
  TRACK_END_VERBS,
  type FollowUpNextStepView,
  type FollowUpStepView,
  type FollowUpView,
} from "@/lib/follow-up-view";
import type { LeadSummary } from "@/lib/lead-types";
import type { LeadZone } from "@/lib/lead-zone";
import { formatEastern, isTaskOverdue, taskOutreachBlock } from "@/lib/tasks";
import { formatLongDate } from "@/lib/time";
import { EmailButton } from "@/components/email/email-button";
import { EasternDueTime, TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { useNow } from "@/components/time/use-now";
import { CallButton } from "./click-to-call";
import { FollowUpPaused } from "./follow-up-paused";
import { OverdueChip, type TaskLead } from "./lead-tasks";
import { RescheduleTask } from "./reschedule-task";
import { StatusLamp, StatusTag } from "./status";

/**
 * The Follow-up panel on the lead record and the slide-over (unit 3.7a-2;
 * done rule `docs/done/follow-up.md` 5: "the lead record and slide-over show
 * the current track, the step that is due and what comes next"; "Every open
 * lead has a dated next step").
 *
 * - A running track: its name, Day 1 (US Eastern) and who started it, then
 *   its steps on a rail, in order: the ones done (who, when), the one that is
 *   due (due time in US Eastern and the lead's own time, overdue in red, with Call
 *   and, for an email step, "Write email" for its owner and admins; unit
 *   3.26: the draft line's chip reads "AI draft ready"),
 *   the ones to come (their day), and how the track ends, down to the status
 *   the lead moves to. Nurture never ends, so it shows the open check-in and
 *   the next one, and counts the earlier ones. Unit 3.7c: the Meeting booked
 *   track shows the meeting time (the lead's agreed time, in US Eastern and
 *   the lead's time), or says plainly that none is saved.
 * - No track running: "No follow-up running; log an outcome to start one",
 *   or (unit 3.27) the lead's default next step after Interested or Not
 *   connected, with its due time, Call and Reschedule,
 *   and how the last track ended, if there was one (`lead_tracks`). R06: on
 *   a do-not-call lead, "Contact stopped: no follow-up runs" instead, and on
 *   a lead paused by a do-not-call phone match, that its follow-up waits for
 *   the Review item; neither invites one, and how the last track ended
 *   stays as history.
 *
 * Unit 5.5a (done rule cadences.md 2): a track paused after the lead replied
 * by email shows "Paused since <time ET>: <name> replied", the step that was
 * due, and Resume and End the track (src/components/leads/follow-up-paused.tsx);
 * its open step reads "Paused" instead of due or overdue, and can't be
 * rescheduled until it is resumed.
 *
 * The step's own Complete, Edit and Delete stay in the Tasks section below;
 * this panel is about the track. Unit 3.21: the open step has Reschedule
 * too, and the steps to come are dated from a moved step. It reloads with
 * the record (live).
 */

type FollowUpLead = TaskLead &
  Partial<Pick<LeadSummary, "status" | "version" | "publishedEmailCandidate">> & { followUp: FollowUpView; canEdit?: boolean };

export function LeadFollowUp({ lead, heading }: { lead: FollowUpLead; heading: React.ReactNode }) {
  const view = lead.followUp;
  const zone = useLeadZone(lead);
  // Unit 3.7c: says when the Meeting booked track's meeting time has passed (null until the browser's clock is read).
  const now = useNow();

  if (view.state !== "active") {
    // R06: a stopped contact's panel doesn't invite a follow-up; how the last track ended stays as history. A
    // do-not-call lead never gets one; a paused lead's steps wait, unlisted and unannounced, until its Review item
    // is resolved.
    const stopped = lead.doNotCall ? "do_not_call" : lead.outreachBlock === "dnc_phone_review" ? "paused" : null;
    // Unit 3.27 (next-step-always.md 1, 2 and 4): Interested or Not connected set a default next step instead of a track.
    const nextStep = stopped === "do_not_call" ? null : (view.nextStep ?? null);
    return (
      <div data-lead-follow-up={view.state} data-follow-up-stopped={stopped ?? undefined}>
        <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">{heading}</div>
        {nextStep && stopped === null ? (
          <NextStepItem step={nextStep} lead={lead} zone={zone} />
        ) : (
          <p className="mt-1 text-[0.9375rem] font-semibold" data-follow-up-none>
            {stopped === "do_not_call" ? STOPPED_FOLLOW_UP_TEXT : stopped === "paused" ? PAUSED_FOLLOW_UP_TEXT : NO_FOLLOW_UP_TEXT}
          </p>
        )}
        {view.state === "ended" ? (
          <div className="mt-1 text-sm leading-relaxed text-copy" data-follow-up-ended={view.status}>
            <p>
              Last follow-up: <span className="font-semibold text-carbon">{view.track.label}</span>, {TRACK_END_VERBS[view.status]}
              {view.endedAt ? ` ${formatEastern(view.endedAt)}` : ""}.
            </p>
            {view.endReason || view.endStatus ? (
              <p>
                {view.endReason ? `${sentence(view.endReason)}.` : ""}
                {view.endStatus ? (
                  <>
                    {view.endReason ? " " : ""}It moved the lead to <StatusTag status={view.endStatus} className="font-semibold text-carbon" />.
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : stopped || nextStep ? null : (
          <p className="mt-1 text-sm text-copy">
            Choose the call&apos;s outcome in Status (a note is optional), or set its disposition in JustCall.
          </p>
        )}
      </div>
    );
  }

  const { track, paused } = view;
  const meetingPassed = track.meetingAt !== null && now !== null && Date.parse(track.meetingAt) <= now;
  // Unit 5.5a: End the track logs the outcome with the lead's status box control, which needs its status and version.
  const outcomeLead =
    lead.status !== undefined && lead.version !== undefined
      ? {
          id: lead.id,
          organizationName: lead.organizationName,
          status: lead.status,
          version: lead.version,
          doNotCall: lead.doNotCall,
          workingEmail: lead.workingEmail,
          publishedEmailCandidate: lead.publishedEmailCandidate,
          phone: lead.phone,
          mailingAddress: lead.mailingAddress,
          canEdit: Boolean(lead.canEdit),
        }
      : null;
  return (
    <div data-lead-follow-up="active" data-track-kind={track.kind} data-follow-up-state={paused ? "paused" : "running"}>
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">
        {heading}
        <span className="rounded-chip bg-carbon px-2.5 py-0.5 text-sm font-semibold text-sheet" data-follow-up-track>
          {track.label}
        </span>
        {paused ? (
          <span className="rounded-chip border border-slip px-2 py-0.5 text-xs font-bold text-carbon" data-follow-up-paused-chip>
            Paused
          </span>
        ) : null}
      </div>
      {paused ? (
        <FollowUpPaused
          pause={paused}
          step={view.steps.find((s) => s.state === "open") ?? null}
          trackLabel={track.label}
          lead={outcomeLead}
          zone={zone}
        />
      ) : null}
      {track.kind === "meeting" ? (
        // Unit 3.7c: the Meeting booked track goes by the meeting time (the lead's agreed time), not by days.
        <p
          className="mt-1 text-[0.9375rem] leading-snug"
          data-follow-up-meeting={track.meetingAt ? (meetingPassed ? "passed" : "set") : "none"}
        >
          {track.meetingAt ? (
            <>
              <span className="font-semibold">Meeting: </span>
              <TwoZoneTime instant={track.meetingAt} zone={zone} withDate />
              {meetingPassed ? (
                <span className="font-semibold text-stop"> This time has passed: log how the meeting went.</span>
              ) : null}
            </>
          ) : (
            <span className="font-semibold text-stop">No meeting time saved: set the lead&apos;s Agreed time (ET) to the meeting time.</span>
          )}
        </p>
      ) : null}
      <p className="text-sm text-copy">
        {track.kind === "meeting" ? "Booked" : "Day 1 is"} {formatLongDate(track.dayOne)} (US Eastern)
        {track.startedByName ? `, started by ${track.startedByName}` : ""}.
        {track.variantNote ? ` ${track.variantNote}` : ""}
        {view.earlierCheckIns ? ` ${view.earlierCheckIns} ${view.earlierCheckIns === 1 ? "check-in" : "check-ins"} done so far.` : ""}
      </p>
      <ol aria-label={`${track.label} follow-up steps`} className="mt-3">
        {view.steps.map((step) => (
          <StepItem
            key={step.index}
            step={step}
            trackLabel={track.label}
            lead={lead}
            zone={zone}
            invite={track.kind === "meeting" && step.index === 0 ? { meetingAt: track.meetingAt } : null}
            paused={paused !== null}
          />
        ))}
        <li className="relative pl-6" data-follow-up-end>
          {view.endStatus ? (
            <StatusLamp status={view.endStatus} className="absolute top-1 -left-1.5 size-3.5 rounded-[3px]" />
          ) : (
            <span aria-hidden="true" className="absolute top-2 -left-1.25 h-0.5 w-3 bg-copy" />
          )}
          <p className="text-[0.9375rem] leading-snug">
            <span className="font-semibold">Then: </span>
            {view.endText}
          </p>
        </li>
      </ol>
    </div>
  );
}

/**
 * Unit 3.27 (done rules next-step-always.md 1, 2 and 4): the lead's default
 * next step when no track is running ("Interested: next step"), with its due
 * time (US Eastern and the lead's own), its owner, Call and Reschedule, like
 * a track's open step. Complete stays in the Tasks section below.
 */
function NextStepItem({ step, lead, zone }: { step: FollowUpNextStepView; lead: FollowUpLead; zone: LeadZone | null }) {
  const now = useNow();
  const overdue = now !== null && isTaskOverdue({ status: "open", dueAt: step.dueAt }, new Date(now));
  const blocked = taskOutreachBlock(lead);
  return (
    <div className="mt-1" data-follow-up-next-step data-overdue={overdue ? "true" : undefined}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.9375rem] leading-snug">
        <span className="font-semibold wrap-break-word" data-follow-up-next-step-title>
          Next step: {step.title}
        </span>
        {overdue ? <OverdueChip /> : <span className="rounded-chip bg-focus px-2 py-0.5 text-xs font-bold text-sheet">Due next</span>}
      </p>
      <EasternDueTime instant={step.dueAt} zone={zone} className="mt-1 text-[0.9375rem]" timeClassName={overdue ? "font-semibold text-stop" : ""} />
      <p className="mt-0.5 text-sm text-copy">
        For {step.ownerName ?? "nobody (account removed)"}. No follow-up is running: booking a meeting or logging the call&apos;s outcome
        completes this step.
      </p>
      {/* Unit 3.5 (comments.md rule 4): no Call or Reschedule for someone who may not change the lead (a rep who
          sees it only through a mention); the server refuses both anyway. */}
      {step.canManage && lead.canEdit !== false ? (
        blocked ? (
          <p className="mt-2 text-sm font-semibold text-stop">{blocked}</p>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-2" data-follow-up-actions>
            <CallButton lead={lead} />
            <RescheduleTask task={{ id: step.taskId, title: step.title, dueAt: step.dueAt }} zone={zone} />
          </div>
        )
      ) : null}
    </div>
  );
}

/** "the lead is now Interested" → "The lead is now Interested" (the reason is stored mid-sentence). */
function sentence(text: string): string {
  const trimmed = text.trim().replace(/\.$/, "");
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

const STATE_WORDS: Record<FollowUpStepView["state"], string> = {
  done: "Done",
  open: "Due",
  upcoming: "To come",
  skipped: "Passed",
};

function StepItem({
  step,
  trackLabel,
  lead,
  zone,
  paused = false,
  invite = null,
}: {
  step: FollowUpStepView;
  trackLabel: string;
  lead: FollowUpLead;
  zone: LeadZone | null;
  /** Unit 5.5a: the track is paused after a reply, so its open step isn't due. */
  paused?: boolean;
  /** Run 3 (R04, R05): the Meeting booked invite step, done by Prepare invite (the calendar invite). */
  invite?: { meetingAt: string | null } | null;
}) {
  const now = useNow();
  const labelId = useId();
  const overdue =
    step.state === "open" && step.dueAt !== null && now !== null && isTaskOverdue({ status: "open", dueAt: step.dueAt, paused }, new Date(now));
  const rail = step.state === "done" || step.state === "skipped" ? "border-carbon" : "border-ruling";
  const blocked = taskOutreachBlock(lead);
  const title = `${trackLabel}: ${step.name}`;

  return (
    <li
      className={`relative border-l-2 pb-4 pl-6 ${rail}`}
      aria-labelledby={labelId}
      data-follow-up-step={step.state}
      data-overdue={overdue ? "true" : undefined}
      aria-current={step.state === "open" ? "step" : undefined}
    >
      <Marker state={step.state} overdue={overdue} />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.9375rem] leading-snug">
        <span id={labelId} className={`font-semibold wrap-break-word ${step.state === "upcoming" ? "text-copy" : ""}`} data-follow-up-step-name>
          {step.name}
        </span>
        <span className="sr-only">({STATE_WORDS[step.state]})</span>
        {step.state === "open" ? (
          paused ? (
            <span className="rounded-chip border border-slip px-2 py-0.5 text-xs font-bold text-carbon" data-follow-up-step-paused>
              Paused
            </span>
          ) : overdue ? (
            <OverdueChip />
          ) : (
            <span className="rounded-chip bg-focus px-2 py-0.5 text-xs font-bold text-sheet">Due next</span>
          )
        ) : null}
      </p>
      {step.state === "done" ? (
        <p className="mt-0.5 text-sm text-copy">
          Done{step.completedByName ? ` by ${step.completedByName}` : ""}
          {step.completedAt ? `, ${formatEastern(step.completedAt)}` : ""}
        </p>
      ) : step.state === "skipped" ? (
        <p className="mt-0.5 text-sm text-copy" data-follow-up-skipped={step.skippedPassed ? "time-passed" : undefined}>
          {step.skippedPassed ? "Skipped: its time had already passed, so it was never set." : "Passed without being completed."}
        </p>
      ) : step.state === "upcoming" ? (
        <p className="mt-0.5 text-sm text-copy" data-follow-up-when>
          {step.when}
        </p>
      ) : null}
      {step.state === "open" && step.dueAt ? (
        <>
          <EasternDueTime instant={step.dueAt} zone={zone} className="mt-1 text-[0.9375rem]" timeClassName={overdue ? "font-semibold text-stop" : ""} />
          <p className="mt-0.5 text-sm text-copy">For {step.ownerName ?? "nobody (account removed)"}</p>
          {step.aiDraft && !blocked ? <AiDraftLine draft={step.aiDraft} /> : null}
          {step.canManage ? (
            blocked ? (
              <p className="mt-2 text-sm font-semibold text-stop">{blocked}</p>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden" data-follow-up-actions>
                {step.action !== "email" ? <CallButton lead={lead} /> : null}
                {step.templateKey && step.taskId ? (
                  // Unit 3.26: "Write email"; the draft line just above carries the one "AI draft ready" chip.
                  // Run 3 (R04, R05): the invite step's button is Prepare invite, with the meeting time.
                  <EmailButton
                    lead={lead}
                    step={{ taskId: step.taskId, title, ...(invite ? { invite: true, meetingAt: invite.meetingAt, now: now === null ? undefined : new Date(now) } : {}) }}
                  />
                ) : null}
              </div>
            )
          ) : null}
          {/* Unit 3.21 (reschedule-step.md 1): move the step; the steps to come follow it (rule 2). */}
          {/* Unit 5.5a: a paused step is moved by resuming it first (the server refuses a move too). */}
          {step.canManage && step.taskId && !paused ? (
            <div className="mt-2 flex flex-wrap items-center gap-2" data-follow-up-reschedule>
              <RescheduleTask task={{ id: step.taskId, title, dueAt: step.dueAt }} zone={zone} />
            </div>
          ) : null}
        </>
      ) : null}
    </li>
  );
}

/**
 * Units 3.7b and 3.7b-2 (done rules follow-up.md 9 and 9a, "the step says
 * so"): on an open email step, whether the email is drafted by the CRM (a
 * ready draft gets the "AI draft ready" chip, unit 3.26) or starts from the template, and why.
 */
function AiDraftLine({ draft }: { draft: NonNullable<FollowUpStepView["aiDraft"]> }) {
  const ready = draft.state === "ready";
  return (
    <p className="mt-1 max-w-prose text-sm leading-snug wrap-break-word text-copy" data-follow-up-ai-draft={draft.state}>
      {/* Unit 3.26 (sales-small-fixes.md 6): the same words as the chip beside "Write email" elsewhere. */}
      {ready ? (
        <span className="mr-1.5 rounded-chip border border-ruling bg-pad px-1.5 py-px text-xs font-semibold text-carbon" data-ai-draft-ready>
          AI draft ready
        </span>
      ) : null}
      {draft.note}
    </p>
  );
}

/** The rail's marker: filled with a tick when done, a ring when due (red when overdue), hollow to come. */
function Marker({ state, overdue }: { state: FollowUpStepView["state"]; overdue: boolean }) {
  if (state === "done") {
    return (
      <span aria-hidden="true" className="absolute top-0.5 -left-2.25 inline-flex size-4 items-center justify-center rounded-full bg-carbon text-sheet">
        <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m2.5 6.2 2.3 2.3 4.7-5" />
        </svg>
      </span>
    );
  }
  if (state === "open") {
    return (
      <span
        aria-hidden="true"
        className={`absolute top-0.5 -left-2.25 inline-flex size-4 items-center justify-center rounded-full border-2 bg-sheet ${overdue ? "border-stop" : "border-focus"}`}
      >
        <span className={`size-1.5 rounded-full ${overdue ? "bg-stop" : "bg-focus"}`} />
      </span>
    );
  }
  if (state === "skipped") {
    return <span aria-hidden="true" className="absolute top-1 -left-1.75 size-3 rounded-full border-2 border-carbon bg-sheet" />;
  }
  return <span aria-hidden="true" className="absolute top-1 -left-1.75 size-3 rounded-full border-2 border-ruling bg-sheet" />;
}
