"use client";

import type { LeadSummary } from "@/lib/lead-types";
import {
  describeDueAt,
  dueLabel,
  LEAD_STATE_LABELS,
  obligationOf,
  obligationTitle,
  REVIEW_REASON_LABELS,
  type LeadObligation,
  type LeadState,
} from "@/lib/obligation";
import { TRACK_LABELS, type TrackKind } from "@/lib/follow-up";
import { useNow } from "@/components/time/use-now";

/**
 * Run 2, the shared rule on screen: the lead's state and what it owes next,
 * the same way on every list, the board card, Today, the slide-over and the
 * record. Everything here reads `LeadSummary.obligation` (derived once, by
 * src/server/obligation.ts); none of it reads the stored cold step.
 */

/** The state chip (lead-states.md 2). Do not call reads as a stop; Review asks for a look. */
export function StateTag({ state, className = "" }: { state: LeadState; className?: string }) {
  const tone =
    state === "do_not_call"
      ? "hatch border-transparent text-stop"
      : state === "review"
        ? "border-slip text-slip"
        : state === "never_called"
          ? "border-carbon text-carbon"
          : "border-ruling text-copy";
  return (
    <span
      className={`inline-flex items-center rounded-chip border bg-sheet px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${tone} ${className}`}
      data-lead-state={state}
    >
      {LEAD_STATE_LABELS[state]}
    </span>
  );
}

/** Formats with the date always shown (no clock to compare with: before hydration, and for appointments). */
const NO_CLOCK = new Date(0);

/**
 * The due time in Eastern with its lateness ("2:31 PM ET · 58 minutes
 * late", R02-A), or "No due date" (a Never called lead has none, lead-states.md 3).
 * Before hydration the date and time show without lateness, so server and browser agree.
 */
export function ObligationDue({
  obligation,
  className = "",
  withLabel = false,
}: {
  obligation: LeadObligation;
  className?: string;
  /** "Invite due" / "Agreed for" / "Due" before the time (the Work panel), so an appointment never reads as a deadline. */
  withLabel?: boolean;
}) {
  const clock = useNow();
  if (!obligation.dueAt) return <span className={`text-copy ${className}`}>No due date</span>;
  const now = clock === null ? null : new Date(clock);
  const due = describeDueAt(obligation.dueAt, now ?? NO_CLOCK);
  const late = now !== null && due.late;
  return (
    <span className={className} data-obligation-due={obligation.dueAt} data-overdue={late ? "true" : undefined}>
      <span className={late ? "font-semibold text-stop" : ""}>
        {withLabel ? `${dueLabel(obligation.kind)} ` : ""}
        {due.at}
      </span>
      {late ? <span className="font-semibold text-stop"> · {due.late}</span> : null}
    </span>
  );
}

/** What is owed, in words, with its owner when someone other than the lead's rep owns it. */
export function ObligationLine({ lead, className = "" }: { lead: Pick<LeadSummary, "obligation" | "assignedRepId">; className?: string }) {
  const obligation = obligationOf(lead);
  const otherOwner = obligation.ownerId && obligation.ownerId !== lead.assignedRepId ? obligation.ownerName : null;
  return (
    <span className={className} data-obligation-kind={obligation.kind}>
      <span className="break-words">{obligationTitle(obligation)}</span>
      {otherOwner ? <span className="text-copy"> · {otherOwner}</span> : null}
      <StateDetail obligation={obligation} className="block" />
    </span>
  );
}

/**
 * The words under a state: why a lead is in Review, or, In follow-up, which
 * track and step (lead-states.md 2: "shows which track and step").
 */
export function StateDetail({ obligation, className = "" }: { obligation: LeadObligation; className?: string }) {
  if (obligation.state === "review" && obligation.reviewReason) {
    return <span className={`text-sm text-copy ${className}`}>{REVIEW_REASON_LABELS[obligation.reviewReason]}</span>;
  }
  if (obligation.state === "in_follow_up" && obligation.trackKind && obligation.trackKind in TRACK_LABELS) {
    return (
      <span className={`text-sm text-copy ${className}`} data-obligation-track={obligation.trackKind}>
        {TRACK_LABELS[obligation.trackKind as TrackKind]} follow-up
        {obligation.trackStep != null ? `, step ${obligation.trackStep + 1}` : ""}
      </span>
    );
  }
  return null;
}

/** The meeting time (an appointment), labelled apart from any deadline (R02). */
export function AppointmentLine({ obligation, className = "" }: { obligation: LeadObligation; className?: string }) {
  if (!obligation.appointmentAt || obligation.kind === "meeting") return null;
  return (
    <span className={`text-copy ${className}`} data-obligation-appointment>
      Meeting {describeDueAt(obligation.appointmentAt, NO_CLOCK).at}
    </span>
  );
}
