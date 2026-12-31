import type { LeadSummary } from "./lead-types";
import { statusLabel } from "./statuses";
import type { LeadStatus } from "./status-values";

/**
 * Unit 3.25 (docs/done/call-outcome-prompt.md): log the outcome when a call
 * made from the CRM ends. Shapes and wording shared by the server
 * (src/server/call-outcome.ts), the dock's prompt
 * (src/components/dock/call-outcome-prompt.tsx) and a lead's Calls panel
 * (src/components/calls/lead-calls-panel.tsx). Pure and safe in the browser.
 *
 * Nothing here logs anything: an outcome is logged only through the outcome
 * buttons (src/components/leads/outcome-buttons.tsx) and the status action
 * they call, exactly as on the lead's status box (rule 1). A call "has an
 * outcome" when JustCall's disposition for it set a status, or a person
 * logged an outcome on the lead after the call started and before the next
 * call on the lead (`assignCallOutcomes`).
 */

/** The prompt's buttons, in the done rule's order (rule 1); the other statuses stay under "More". */
export const CALL_PROMPT_OUTCOMES: readonly LeadStatus[] = [
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "meeting_booked",
  "not_interested",
  "nurture",
  "do_not_call",
];

/** How often the open prompt asks the server again, besides live updates (in case they are down). */
export const CALL_PROMPT_RECHECK_MS = 15_000;

/**
 * A call matched to the lead counts as the CRM's call when JustCall's start
 * time is at most this long before the "Call started" row (the two clocks
 * differ a little); used only when JustCall's call id doesn't match.
 */
export const CALL_MATCH_SLACK_MS = 2 * 60_000;

/** What the outcome buttons need of the lead (`OutcomeLead`), plus the contact's name for the prompt. */
export type CallOutcomeLead = Pick<
  LeadSummary,
  | "id"
  | "organizationName"
  | "personName"
  | "status"
  | "version"
  | "doNotCall"
  | "workingEmail"
  | "publishedEmailCandidate"
  | "phone"
  | "mailingAddress"
> & { canEdit: boolean };

/** A call's outcome, as its Calls panel row and the dock see it. */
export type CallOutcome =
  /** JustCall's disposition for the call set a status. */
  | { by: "justcall"; status: LeadStatus; disposition: string }
  /** A person logged an outcome on the lead after the call started (the prompt, the status box, Today…). */
  | { by: "person"; status: LeadStatus; name: string | null };

/** What GET /api/leads/:id/call-outcome answers: the lead for the buttons, and the call's outcome so far. */
export interface CallOutcomeCheck {
  lead: CallOutcomeLead;
  /** Null: nothing logged yet, the prompt stays open. */
  outcome: CallOutcome | null;
}

/** One call on a lead, for `assignCallOutcomes`. */
export interface CallForOutcome {
  id: string;
  /** JustCall's start time, else when the CRM first heard of the call. */
  at: Date;
  /** The status JustCall's handled disposition set, or null (none, or a note-only one). */
  dispositionStatus: LeadStatus | null;
  disposition: string | null;
}

/** An outcome a person logged on the lead (a `status_change` row that logged an outcome). */
export interface LoggedOutcome {
  at: Date;
  status: LeadStatus;
  name: string | null;
}

/**
 * Each call's outcome: the first outcome a person logged from the call's
 * start up to the next call on the lead, else the status its JustCall
 * disposition set, else null ("No outcome", with "Log outcome", rule 3).
 * `calls` in any order; `logged` in any order.
 */
export function assignCallOutcomes(calls: readonly CallForOutcome[], logged: readonly LoggedOutcome[]): Map<string, CallOutcome | null> {
  const byTime = [...calls].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  const outcomes = [...logged].sort((a, b) => a.at.getTime() - b.at.getTime());
  const result = new Map<string, CallOutcome | null>();
  byTime.forEach((call, i) => {
    const from = call.at.getTime();
    const until = i + 1 < byTime.length ? byTime[i + 1].at.getTime() : Number.POSITIVE_INFINITY;
    const person = outcomes.find((o) => o.at.getTime() >= from && o.at.getTime() < until);
    if (person) result.set(call.id, { by: "person", status: person.status, name: person.name });
    else if (call.dispositionStatus && call.disposition)
      result.set(call.id, { by: "justcall", status: call.dispositionStatus, disposition: call.disposition });
    else result.set(call.id, null);
  });
  return result;
}

/** The disposition as the rep set it, without JustCall's list name ("ProperlyPR Sales: No Answer" → "No Answer"). */
export function dispositionText(disposition: string): string {
  const colon = disposition.indexOf(":");
  const code = colon >= 0 ? disposition.slice(colon + 1).trim() : "";
  return code || disposition.trim();
}

/**
 * The line the dock shows once the outcome was logged before the rep answered
 * the prompt (rule 2): JustCall's disposition, or someone on another screen.
 * `now` is the lead's status as it is (the follow-up may have moved it on).
 */
export function callOutcomeResultLine(organizationName: string, outcome: CallOutcome, now: LeadStatus): string {
  const after = now !== outcome.status ? ` It is now ${statusLabel(now)}.` : "";
  if (outcome.by === "justcall") {
    return `JustCall logged “${dispositionText(outcome.disposition)}” for this call: ${organizationName} moved to ${statusLabel(outcome.status)}.${after}`;
  }
  return `${outcome.name ?? "Someone"} already logged ${statusLabel(outcome.status)} on ${organizationName}.${after}`;
}

/** The Calls panel's Outcome value. */
export function callOutcomeLabel(outcome: CallOutcome): string {
  return outcome.by === "justcall"
    ? `${statusLabel(outcome.status)} (JustCall: ${dispositionText(outcome.disposition)})`
    : `${statusLabel(outcome.status)}${outcome.name ? ` (logged by ${outcome.name})` : ""}`;
}
