import type { LeadStatus } from "./status-values";

/**
 * Stop on reply (unit 5.5a; done rule `docs/done/cadences.md` 2, the email
 * half): pure wording and choices shared by the server (src/server/track-pause.ts,
 * src/server/follow-up.ts) and the screens. Safe in the browser.
 *
 * When a lead replies by email while its follow-up track has an open step,
 * the track is paused: the step is kept, with its due time, but nothing lists
 * it as due until someone chooses Resume (the step is due again at its own
 * time, or now if that has passed) or ends the track with an outcome.
 */

/** Who replied, as the timeline, the panel, Today and the bell say it ("Someone" when unknown). */
export function replierName(by: string | null | undefined): string {
  return by?.trim() || "Someone";
}

/** The step's line on Today, the bell and the record's Tasks: "Paused: Jane Doe replied". */
export function pausedStepText(by: string | null | undefined): string {
  return `Paused: ${replierName(by)} replied`;
}

/** The bell's title for the reply that paused the follow-up: "Jane Doe replied, follow-up paused". */
export function replyPausedTitle(sender: string | null | undefined): string {
  return `${replierName(sender)} replied, follow-up paused`;
}

/** The timeline row the pause writes (by "CRM (automatic)"). */
export function pausedRowText(by: string, trackLabel: string, stepLine: string): string {
  return `Follow-up paused: ${replierName(by)} replied. The ${trackLabel} follow-up's open step waits, no longer due, until someone chooses Resume or End the track: ${stepLine}.`;
}

/** The row for another reply while the track is already paused (no second bell). */
export function stillPausedRowText(by: string, trackLabel: string): string {
  return `${replierName(by)} replied again: the ${trackLabel} follow-up stays paused.`;
}

/** The row Resume writes: "Follow-up resumed by Sehar. …". */
export function resumedRowText(person: string, trackLabel: string, stepLine: string, how: "resume" | "completed" | "invite" = "resume"): string {
  if (how === "invite") return `Follow-up resumed: the calendar invite was sent, which does the paused step; the ${trackLabel} follow-up carries on.`;
  return how === "completed"
    ? `Follow-up resumed by ${person}, who completed the paused step: the ${trackLabel} follow-up carries on.`
    : `Follow-up resumed by ${person}: the ${trackLabel} follow-up carries on. ${stepLine}.`;
}

/** `lead_tracks.end_reason` for a paused track that an outcome ended (End the track, or any logged outcome). */
export const REPLIED_END_REASON = "replied";

/** The refusal for Reschedule (or a due time edited) on a paused step. */
export const RESUME_FIRST_MESSAGE = "Resume the follow-up first.";

/** Resume on a lead whose track isn't paused (someone else resumed or ended it first). */
export const NOT_PAUSED_MESSAGE = "This follow-up isn't paused any more. Refresh to see where it is.";

/**
 * The outcomes "End the track" offers in its main row, in order: the ones
 * the engine treats as the end of a conversation after a reply, each starting
 * its own track or Nurture, or stopping the follow-up (Interested, Closed for
 * now). Every other status stays under the control's "More", as everywhere.
 */
export const END_TRACK_OUTCOMES: readonly LeadStatus[] = [
  "email_requested",
  "callback_requested",
  "meeting_booked",
  "interested",
  "not_interested",
  "nurture",
  "closed_for_now",
];
