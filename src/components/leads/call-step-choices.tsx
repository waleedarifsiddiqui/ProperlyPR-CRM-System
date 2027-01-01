"use client";

import { startTransition, useId, useRef, useState } from "react";
import type { LeadSummary } from "@/lib/lead-types";
import type { LeadStatus } from "@/lib/status-values";
import { requestLeadFocus } from "@/components/workspace/lead-focus";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { newKey, OutcomeButtons, SAME_CLICK_MS } from "./outcome-buttons";
import { useLeadActions } from "./use-lead-actions";

/**
 * Unit 3.26 (done rule sales-small-fixes.md 1, "Complete on a call step no
 * longer means a silent No answer"): a follow-up call step's row offers two
 * choices instead of a bare Complete, on Today, in the bell and on the record.
 *
 *  - **No answer** logs the outcome through the same server path as the
 *    outcome buttons (`useLeadActions().changeStatus` → `changeStatusAction`):
 *    one timeline row by the person, and the follow-up moves on as it does for
 *    a No answer logged anywhere (the engine's own row). The toast says what is
 *    next (rule 3). A double click reuses its click id (R08-C), so it logs once;
 *    a later press on the same row (a step not yet due stays open) logs again.
 *  - **They answered → log outcome** opens the outcome buttons for the lead:
 *    under the row (`answered="inline"`, where the row has the lead's status
 *    and version), or in the lead's slide-over, whose top has them
 *    (`answered="panel"`, the bell).
 *
 * A hand-made task, and an email step, keep Complete (the callers decide with
 * `isCallStep`). The server checks the person may change the lead, as for
 * every outcome.
 */

export type CallStepLead = Pick<LeadSummary, "id" | "organizationName"> & {
  status: LeadStatus;
  version?: number;
  canEdit?: boolean;
} & Partial<Pick<LeadSummary, "doNotCall" | "workingEmail" | "publishedEmailCandidate" | "phone" | "mailingAddress">>;

const BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

export function CallStepChoices({
  lead,
  answered,
  onLogged,
  onOpenPanel,
  disabled = false,
  className = "",
}: {
  lead: CallStepLead;
  /** Where "They answered" shows the outcome buttons: under the row, or in the slide-over. */
  answered: "inline" | "panel";
  /** After an outcome was saved from here (Today takes the row away). */
  onLogged?: () => void;
  /** Before the slide-over opens (the bell closes its panel). */
  onOpenPanel?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const { changeStatus } = useLeadActions();
  const { openLead } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  // R08-C: a click's id. A second press within SAME_CLICK_MS (a double click) reuses it, so the server saves it
  // once; any later press is a new try ("No answer" again, which the follow-up counts) with a new id.
  const lastClick = useRef<{ key: string; at: number } | null>(null);
  const inline = answered === "inline" && lead.version !== undefined;

  const noAnswer = () => {
    if (busy) return;
    const now = Date.now();
    const kept = lastClick.current;
    const requestKey = kept && now - kept.at < SAME_CLICK_MS ? kept.key : newKey();
    lastClick.current = { key: requestKey, at: now };
    setBusy(true);
    startTransition(async () => {
      const saved = await changeStatus(lead, "no_answer", { requestKey });
      setBusy(false);
      if (saved) onLogged?.();
    });
  };

  const theyAnswered = () => {
    if (inline) {
      setOpen((o) => !o);
      return;
    }
    onOpenPanel?.();
    requestLeadFocus(lead.id, "outcomes");
    openLead(lead.id);
  };

  return (
    <>
      <div className={`flex flex-wrap items-center gap-2 ${className}`} role="group" aria-label="Did they answer?" data-call-step-choices={lead.id}>
        <button type="button" onClick={noAnswer} disabled={disabled || busy} className={BUTTON} data-call-step="no_answer">
          {busy ? "Logging…" : "No answer"}
        </button>
        <button
          type="button"
          onClick={theyAnswered}
          disabled={disabled || busy}
          aria-expanded={inline ? open : undefined}
          aria-controls={inline && open ? `${id}-outcomes` : undefined}
          aria-label="They answered: log the outcome"
          className={`${BUTTON} ${open ? "border-carbon" : ""}`}
          data-call-step="answered"
        >
          They answered <span aria-hidden="true">&nbsp;→&nbsp;</span> log outcome
        </button>
      </div>
      {inline && open ? (
        <div id={`${id}-outcomes`} className="mt-2 basis-full rounded-panel border border-ruling bg-pad p-3" data-call-step-outcomes>
          <OutcomeButtons
            lead={{ ...lead, version: lead.version ?? 1, canEdit: lead.canEdit ?? true }}
            noteField="toggle"
            label={`Log the outcome for ${lead.organizationName}`}
            onLogged={() => {
              setOpen(false);
              onLogged?.();
            }}
          />
        </div>
      ) : null}
    </>
  );
}
