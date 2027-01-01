"use client";

import { useState } from "react";
import type { PendingSlotView } from "@/lib/meetings";
import { meetingZone, sameAsEastern } from "@/lib/meetings";
import { zoneLabel } from "@/lib/lead-zone";
import { MEETING_STATE_EXPLAINED, meetingStarted, meetingStateOf, needsRecovery } from "@/lib/meeting-state";
import type { LeadStatus } from "@/lib/status-values";
import { EASTERN, formatDayIn, formatTimeIn } from "@/lib/time";
import { PrepareInviteButton } from "@/components/email/email-repair";
import { EmailBlockNotice } from "@/components/email/email-block-notice";
import { useEmailBlock } from "@/components/email/use-email-system";
import { OutcomeButtons } from "@/components/leads/outcome-buttons";
import { useNow } from "@/components/time/use-now";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { CheckCalendarButton, MeetingFacts, MeetingHost, MeetingStateBadge } from "./meeting-state-badge";

/**
 * Run 3 (R04; company-calendar.md 2): an agreed meeting time with no meeting
 * on the company calendar yet, on the Meetings page (the rep's view and
 * Everyone) and the lead's Meetings section. It reads "Pending: invite not
 * sent" with the invite's deadline, who agreed it (the booking credit) and
 * that Hunza is the host, then the one next action, worked out as Emails due
 * does (`dueBlocker`, `dueAction`): Prepare invite, Add email, Confirm this
 * address, or the stop that prevents it. Once the start has passed without an
 * invite it is a missed invitation: no send is offered (the server refuses
 * one too), only Verify outcome or Reschedule, and nothing assumes a no-show.
 */

export function PendingSlotCard({ slot, showLead = false }: { slot: PendingSlotView; showLead?: boolean }) {
  const { openLead } = useWorkspace();
  const clock = useNow();
  const now = clock === null ? null : new Date(clock);
  // The server's reading first (so the first paint is right), then the 15-second clock.
  // The server's "started" counts until the card's clock catches up with it.
  const serverStarted = slot.started || (now !== null && new Date(slot.startsAt).getTime() <= now.getTime());
  const at = serverStarted ? new Date(Math.max(now?.getTime() ?? 0, new Date(slot.startsAt).getTime())) : (now ?? new Date(0));
  // Unit 8.4 (rep-workflow-fixes.md 4): the meeting's state from the one shared derivation (src/lib/meeting-state.ts).
  const state = meetingStateOf({ status: "meeting_booked", agreedTime: slot.startsAt, slot: slot.slot ?? "none", now: at }) ?? "invite_pending";
  const started = meetingStarted(slot.startsAt, at);
  const recovery = needsRecovery(state, slot.startsAt, at);
  // --- Unit 8.3 (rep-workflow-fixes.md 3): the blockers and the action from its one derivation (src/lib/email-blockers.ts),
  // with the company calendar. 8.4 shows them; it doesn't list blockers of its own. ---
  const block = useEmailBlock({ lead: slot.lead, promise: "invitation", appointmentAt: slot.startsAt, now: at })!;
  const action = block.action;
  const { zone, known } = meetingZone(slot);
  const forLead = !known
    ? "lead's time unknown"
    : sameAsEastern(slot.startsAt, zone)
      ? "same time for the lead"
      : `${formatTimeIn(slot.startsAt, zone)} ${zoneLabel(zone, slot.startsAt)} for the lead`;
  return (
    <article
      className="py-3"
      data-pending-slot={slot.leadId}
      data-meeting-status={state === "missed_invitation" ? "missed_invitation" : state === "needs_verification" ? "needs_verification" : "pending"}
      data-lead-row={showLead ? slot.leadId : undefined}
    >
      {showLead ? (
        <p className="text-[0.9375rem] font-semibold wrap-break-word">
          <button type="button" onClick={() => openLead(slot.leadId)} data-meeting-lead className="text-left font-semibold underline-offset-2 hover:underline">
            {slot.organizationName}
          </button>
          {slot.personName ? <span className="font-normal text-copy">, {slot.personName}</span> : null}
        </p>
      ) : null}
      <span className="block" data-meeting-when>
        <span className="block font-semibold tabular-nums" data-zone-time="et">
          {formatDayIn(slot.startsAt, EASTERN)}, {formatTimeIn(slot.startsAt, EASTERN)} ET
        </span>
        <span className="block text-sm text-copy tabular-nums" data-zone-time="lead">
          {forLead}
        </span>
      </span>
      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="text-copy">Meeting booked</span>
        <MeetingStateBadge state={state} />
      </p>
      <MeetingFacts appointmentAt={slot.startsAt} inviteDueAt={started ? null : slot.inviteDueAt} policyDueAt={slot.policyDueAt ?? null} slot={slot.slot ?? "none"} now={at} />
      <MeetingHost hostEmail={slot.hostEmail ?? null} creditName={slot.agreedByName} ownerName={slot.ownerName} />
      {state === "missed_invitation" ? (
        <p className="mt-1 text-sm" data-pending-missed>
          The meeting started before an invite went out, so none can go now. Verify how it went, or reschedule. Nothing is logged as a
          no-show unless you log it.
        </p>
      ) : null}
      {/* Unit 8.4: a create request Google didn't confirm. */}
      {state === "needs_verification" && !started ? (
        <p className="mt-1 text-sm font-semibold text-stop" data-pending-uncertain>
          {MEETING_STATE_EXPLAINED.needs_verification}
        </p>
      ) : null}
      {/* Unit 8.3: every current blocker, strongest first (the address, the company calendar, ...), before the start. */}
      {!started && block.primary ? (
        <div data-pending-blocker={block.primary.code}>
          <EmailBlockNotice block={block} lead={slot.lead} />
        </div>
      ) : null}
      {slot.lead.canEdit ? (
        <div className="mt-2 flex flex-col gap-2">
          {state === "needs_verification" ? <CheckCalendarButton leadId={slot.leadId} /> : null}
          {recovery || action === "verify_or_reschedule" ? (
            <MissedInviteActions lead={slot.lead} />
          ) : state === "invite_pending" && action === "prepare_invite" ? (
            <PrepareInviteButton lead={slot.lead} meetingAt={slot.startsAt} now={now ?? undefined} />
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/**
 * R04: the meeting started before its invite went out. Verify outcome opens
 * the lead's outcome buttons (held → Interested, they missed it → Missed
 * meeting, and so on; the rep says, the CRM infers nothing); Reschedule opens
 * Meeting booked with a new time, which sends the invite for it.
 */
export function MissedInviteActions({
  lead,
}: {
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
    canEdit: boolean;
  };
}) {
  const [mode, setMode] = useState<"idle" | "verify" | "reschedule">("idle");
  const button = "inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash";
  if (!lead.canEdit) return null;
  return (
    <div data-missed-invite-actions>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setMode(mode === "verify" ? "idle" : "verify")}
          aria-expanded={mode === "verify"}
          className={`${button} ${mode === "verify" ? "border-carbon" : ""}`}
          data-verify-outcome
        >
          Verify outcome
        </button>
        <button
          type="button"
          onClick={() => setMode(mode === "reschedule" ? "idle" : "reschedule")}
          aria-expanded={mode === "reschedule"}
          className={`${button} ${mode === "reschedule" ? "border-carbon" : ""}`}
          data-reschedule-missed
        >
          Reschedule
        </button>
      </div>
      {mode !== "idle" ? (
        <div className="mt-2">
          <OutcomeButtons
            key={mode}
            lead={lead}
            label={mode === "verify" ? `How the meeting with ${lead.organizationName} went` : `New meeting time for ${lead.organizationName}`}
            startWith={mode === "reschedule" ? "meeting_booked" : undefined}
            onLogged={() => setMode("idle")}
          />
        </div>
      ) : null}
    </div>
  );
}
