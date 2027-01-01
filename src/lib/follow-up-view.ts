import type { StepAiDraft } from "./ai-draft";
import type { FollowUpTemplateKey } from "./email-templates";
import type { StepAction, TrackEndStatus, TrackKind } from "./follow-up";
import type { LeadStatus } from "./status-values";

/**
 * The record's and slide-over's Follow-up panel (unit 3.7a-2; done rule
 * `docs/done/follow-up.md` 5: "the lead record and slide-over show the
 * current track, the step that is due and what comes next"). The server
 * builds it (src/server/follow-up-view.ts) from `lead_tracks` and the track's
 * step tasks; the panel (src/components/leads/lead-follow-up.tsx) draws it.
 * Plain JSON.
 */

/** One step of the running track as the panel lists it. */
export interface FollowUpStepView {
  index: number;
  /** "Day 3 call, new time of day". */
  name: string;
  action: StepAction;
  /** "Day 6, Jan 5"; "Within 15 minutes"; "Right after the call before it, if that call isn't answered". */
  when: string;
  state: "done" | "open" | "upcoming" | "skipped";
  /** Run 3 (R04): a meeting reminder skipped (or to be skipped) because its time had passed. */
  skippedPassed?: boolean;
  /** The step's task (done and open steps; null for steps not set yet). */
  taskId: string | null;
  /** ISO instant the step is (or was) due; null for steps not set yet. */
  dueAt: string | null;
  /** Done: who completed it and when (ISO), or "logged" when an outcome moved the track on. */
  completedAt: string | null;
  completedByName: string | null;
  /** The open step's owner. */
  ownerName: string | null;
  /** The viewer may act on the open step (its owner or an admin). */
  canManage: boolean;
  /** The email template the step's compose opens with (email and call-and-email steps). */
  templateKey: FollowUpTemplateKey | null;
  /**
   * Units 3.7b and 3.7b-2 (done rules follow-up.md 9 and 9a): on an open
   * email step (any of the five), whether the email is drafted by the CRM or
   * starts from the template, and why ("the step says so"). Only the state
   * and the sentence: the draft itself is only in the compose panel.
   */
  aiDraft?: { state: StepAiDraft["state"]; note: string } | null;
}

export interface FollowUpTrackSummary {
  id: string;
  kind: TrackKind;
  /** "No answer", "Callback requested", "Email requested", "Nurture", "Meeting booked", "Missed meeting". */
  label: string;
  /** Nurture after Not interested: "every 90 days". */
  variantNote: string | null;
  /** Day 1, US Eastern (YYYY-MM-DD). */
  dayOne: string;
  /** ISO instant the track was started. */
  startedAt: string;
  startedByName: string | null;
  /**
   * Unit 3.7c: on the Meeting booked track, the meeting time (the lead's
   * agreed time, ISO), or null when none is saved; null on every other track.
   */
  meetingAt: string | null;
}

/**
 * Unit 5.5a (done rule cadences.md 2): a running track paused because the lead
 * replied by email. Its open step is kept but isn't due; anyone who may change
 * the lead chooses Resume or End the track.
 */
export interface FollowUpPause {
  /** ISO instant it was paused (the reply's arrival). */
  since: string;
  /** Who replied, as the timeline names them ("Jane Doe", or the address). */
  by: string;
  /** The viewer may Resume or End it (`canEditLead`). */
  canAct: boolean;
}

/**
 * Unit 3.27 (done rules next-step-always.md 1, 2 and 4): the lead's default
 * next step after Interested or Not connected, shown where a running track's
 * open step would be, when no track is running.
 */
export interface FollowUpNextStepView {
  taskId: string;
  /** "Interested: next step". */
  title: string;
  /** ISO instant it is due. */
  dueAt: string;
  ownerName: string | null;
  /** The viewer may act on it (its owner or an admin). */
  canManage: boolean;
}

export type FollowUpView =
  /** The lead has never had a track. */
  | { state: "none"; nextStep?: FollowUpNextStepView | null }
  | {
      state: "active";
      track: FollowUpTrackSummary;
      /** Unit 5.5a: set while the track is paused after a reply; null while it runs. */
      paused: FollowUpPause | null;
      /** The steps in order: done ones, the open one, then the ones to come. Nurture shows its next check-ins only. */
      steps: FollowUpStepView[];
      /** Nurture: how many check-ins are already behind it (not listed). */
      earlierCheckIns: number;
      /** How it ends: "If the last call isn't answered either, the lead moves to Closed for now." */
      endText: string;
      /** The status the lead moves to at the end (null for nurture, which goes on). */
      endStatus: LeadStatus | null;
    }
  | {
      /** No track running; the latest one ended (`lead_tracks`). */
      state: "ended";
      track: FollowUpTrackSummary;
      status: TrackEndStatus;
      /** ISO instant it ended. */
      endedAt: string | null;
      /** In words: "Finished after No answer: Day 6 call, new time of day", "the lead is now Interested". */
      endReason: string | null;
      /** Where a finished track moved the lead (Closed for now, Nurture). */
      endStatus: LeadStatus | null;
      /** Unit 3.27: the lead's open default next step, if any. */
      nextStep?: FollowUpNextStepView | null;
    };

/** The line for a lead with no running track (done rule 5's "plainly"). */
export const NO_FOLLOW_UP_TEXT = "No follow-up running; log an outcome to start one.";

/** R06: the line for a do-not-call lead, which never gets a follow-up. */
export const STOPPED_FOLLOW_UP_TEXT = "Contact stopped: no follow-up runs, and logging an outcome won't start one.";

/** R06: the line for a lead paused by a do-not-call phone match (its follow-up waits for the Review item). */
export const PAUSED_FOLLOW_UP_TEXT = "Contact stopped: outreach is paused, so no follow-up is worked until the Review item is resolved.";

/** "finished", "stopped", "replaced" as the panel says it. */
export const TRACK_END_VERBS: Record<TrackEndStatus, string> = {
  finished: "finished",
  stopped: "stopped",
  replaced: "was replaced",
};
