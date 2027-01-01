"use client";

import { startTransition, useState } from "react";
import { resumeFollowUpAction } from "@/app/actions/follow-up";
import type { FollowUpPause, FollowUpStepView } from "@/lib/follow-up-view";
import type { LeadZone } from "@/lib/lead-zone";
import { formatEastern } from "@/lib/tasks";
import { END_TRACK_OUTCOMES, pausedStepText, replierName } from "@/lib/track-pause";
import { EasternDueTime } from "@/components/time/two-zone";
import { Modal, closeDialogOf } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";
import { OutcomeButtons, type OutcomeLead } from "./outcome-buttons";

/**
 * Stop on reply (unit 5.5a; done rule `docs/done/cadences.md` 2): the paused
 * state at the top of the Follow-up panel, on the record and the slide-over.
 *
 * "Paused since <time ET>: <name> replied", the step that was due and when it
 * was due (US Eastern, with the lead's time), and, for anyone who may change
 * the lead, two buttons:
 *  - Resume: the track carries on from its dates (`resumeFollowUpAction`; the
 *    step is due at its own time, or now if that has passed).
 *  - End the track: a small dialog with the outcome buttons (the same control
 *    as the lead's status box, `OutcomeButtons`, so Callback requested asks for
 *    the time, Meeting booked for the date, time and email, and the rest are
 *    under "More"). Saving the outcome is the normal status change: the engine
 *    ends the paused track (reason "replied") and starts the matching track,
 *    or Nurture, or stops the follow-up for a yes.
 *
 * Phone first: the buttons wrap, the dialog fills the width at 390 px and
 * scrolls inside itself; nothing scrolls sideways.
 */

const PRIMARY = "inline-flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60";
const SECONDARY =
  "inline-flex min-h-11 items-center justify-center rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60";

export function FollowUpPaused({
  pause,
  step,
  trackLabel,
  lead,
  zone,
}: {
  pause: FollowUpPause;
  /** The open step that was due when the reply arrived (null if it has gone). */
  step: FollowUpStepView | null;
  trackLabel: string;
  /** The lead as the outcome buttons need it; null when the caller can't give its status and version. */
  lead: OutcomeLead | null;
  zone: LeadZone | null;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState(false);
  const name = replierName(pause.by);

  const resume = () => {
    if (busy || !lead) return;
    setBusy(true);
    startTransition(async () => {
      const result = await resumeFollowUpAction(lead.id);
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: `${trackLabel} follow-up resumed.`, tone: "done" });
    });
  };

  return (
    <div className="mt-2 rounded-panel border-2 border-slip bg-slip-wash px-3 py-3" data-follow-up-paused>
      <p className="text-[0.9375rem] leading-snug font-semibold wrap-break-word" data-follow-up-paused-since>
        Paused since {formatEastern(pause.since)}: {name} replied
      </p>
      {step?.dueAt ? (
        <div className="mt-1 text-sm leading-snug text-copy" data-follow-up-paused-step>
          <p className="wrap-break-word">
            The step that was due: <span className="font-semibold text-carbon">{step.name}</span>
          </p>
          <EasternDueTime instant={step.dueAt} zone={zone} className="mt-0.5" />
          <p className="mt-0.5">It isn&apos;t due, and no reminder goes out, until the follow-up is resumed.</p>
        </div>
      ) : (
        <p className="mt-1 text-sm text-copy">Nothing is due until the follow-up is resumed or ended.</p>
      )}
      {pause.canAct && lead ? (
        <div className="mt-3 flex flex-wrap gap-2" data-follow-up-paused-actions>
          <button type="button" onClick={resume} disabled={busy} className={PRIMARY} data-follow-up-resume>
            {busy ? "Resuming…" : "Resume"}
          </button>
          <button type="button" onClick={() => setEnding(true)} disabled={busy} className={SECONDARY} data-follow-up-end-track>
            End the track
          </button>
        </div>
      ) : (
        <p className="mt-2 text-sm text-copy">Only the lead&apos;s rep or an admin can resume or end it.</p>
      )}
      {ending && lead ? (
        <Modal
          label={`End the ${trackLabel} follow-up`}
          onClose={() => setEnding(false)}
          initialFocus="[data-outcome]"
          className="m-0 mt-auto max-h-[90dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-panel bg-sheet p-0 text-carbon sm:m-auto sm:w-[28rem] sm:rounded-panel sm:shadow-[0_24px_60px_rgb(18_21_49/0.35)]"
        >
          <div className="flex items-center justify-between gap-3 border-b border-ruling px-4 py-2">
            <h2 className="min-w-0 text-base font-bold wrap-break-word">End the {trackLabel} follow-up</h2>
            <button
              type="button"
              onClick={(event) => closeDialogOf(event.currentTarget)}
              className="min-h-10 shrink-0 rounded-chip border border-ruling px-3 text-sm font-semibold"
            >
              Cancel
            </button>
          </div>
          <div className="px-4 py-3" data-follow-up-end-dialog>
            <p className="mb-3 text-sm leading-snug text-copy">
              {name} replied. Choose what came of it: the outcome is logged on the lead as usual, this follow-up ends and the matching one
              starts (or Nurture). Interested or Closed for now stops the follow-up.
            </p>
            <OutcomeButtons
              lead={lead}
              buttons={END_TRACK_OUTCOMES}
              label={`End the ${trackLabel} follow-up with an outcome`}
              onLogged={() => setEnding(false)}
            />
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

/**
 * Unit 5.5a: how a paused step reads on Today's "Your tasks", the bell and the
 * record's Tasks, in place of its due or overdue mark: "Paused: Jane Doe replied".
 */
export function PausedStepChip({ by }: { by: string }) {
  return (
    <span className="rounded-chip border border-slip bg-slip-wash px-2 py-0.5 text-xs font-bold wrap-break-word text-carbon" data-task-paused>
      {pausedStepText(by)}
    </span>
  );
}
