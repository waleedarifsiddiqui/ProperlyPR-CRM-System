"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  CALL_PROMPT_OUTCOMES,
  CALL_PROMPT_RECHECK_MS,
  callOutcomeResultLine,
  type CallOutcomeCheck,
} from "@/lib/call-outcome";
import type { CallPrompt } from "@/lib/dialer";
import { OutcomeButtons } from "@/components/leads/outcome-buttons";
import { useCallChanges, useLeadChanges } from "@/components/workspace/live";

/**
 * Unit 3.25 (docs/done/call-outcome-prompt.md): the dock's outcome prompt,
 * shown in the dock (never a modal) once JustCall's dialer reports that a call
 * made from the CRM has ended (`DockState.prompt`, src/lib/dialer.ts).
 *
 * Rule 1: the lead's name, the outcome buttons (No answer, Voicemail,
 * Callback requested with its time, Email requested, Meeting booked with its
 * time, Not interested, Nurture, Do not call; the rest under "More"), the
 * one-line note box and Skip. The buttons are the lead's own status box
 * (`OutcomeButtons`, the same status action and follow-up), so choosing one
 * logs the outcome exactly as there; once saved, the prompt closes.
 *
 * Rule 2: while open it asks the server (GET /api/leads/:id/call-outcome)
 * whether JustCall's disposition for this call, or someone on another screen,
 * has logged the outcome first: when it opens, whenever the lead or one of its
 * calls changes (live updates), and every CALL_PROMPT_RECHECK_MS in case live
 * updates are down. If so the buttons close and the dock shows what was
 * logged instead (`onResolved`).
 *
 * Rule 3: Skip closes it and logs nothing (the call stays on the lead's Calls
 * panel with "No outcome" and "Log outcome"); the next call closes it too
 * (the dock's reducer).
 *
 * Unit 3.9: also offered from the caller card for an answered incoming call
 * once it has ended (`prompt.inboundSince`, sent as `since`, so the server
 * reads the call as an incoming one; src/server/call-outcome.ts).
 */
type Load = { state: "loading" } | { state: "ready"; check: CallOutcomeCheck } | { state: "gone" } | { state: "error" };

/** After a click on a button, a "someone logged it" answer is this click's own save arriving first: ignored. */
const OWN_SAVE_MS = 15_000;

export function CallOutcomePrompt({
  prompt,
  onClose,
  onResolved,
}: {
  prompt: CallPrompt;
  /** Answered or skipped. */
  onClose: () => void;
  /** Logged before the rep answered: the line the dock shows instead. */
  onResolved: (result: string) => void;
}) {
  const titleId = useId();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const clickedAt = useRef(0);
  const resolvedRef = useRef(onResolved);
  useEffect(() => {
    resolvedRef.current = onResolved;
  });

  const { leadId, callSid, inboundSince } = prompt;

  useEffect(() => {
    let current = true;
    // Unit 3.9: an answered incoming call's prompt (from the caller card) also sends its anchor.
    const params = new URLSearchParams();
    if (callSid) params.set("sid", callSid);
    if (inboundSince) params.set("since", inboundSince);
    const query = params.size ? `?${params}` : "";
    fetch(`/api/leads/${encodeURIComponent(leadId)}/call-outcome${query}`, { cache: "no-store" })
      .then(async (response) => {
        if (response.status === 404) return { state: "gone" } as const;
        return response.ok ? ({ state: "ready", check: (await response.json()) as CallOutcomeCheck } as const) : null;
      })
      .catch(() => null)
      .then((next) => {
        if (!current) return;
        if (next?.state === "ready" && next.check.outcome) {
          const outcome = next.check.outcome;
          // This tab's own click saving: its reply closes the prompt.
          const own = outcome.by === "person" && Date.now() - clickedAt.current < OWN_SAVE_MS;
          if (!own) {
            resolvedRef.current(callOutcomeResultLine(next.check.lead.organizationName, outcome, next.check.lead.status));
            return;
          }
        }
        // Keep the buttons if a background check fails.
        setLoad((previous) => next ?? (previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [leadId, callSid, inboundSince, reload]);

  useEffect(() => {
    const timer = setInterval(() => setReload((n) => n + 1), CALL_PROMPT_RECHECK_MS);
    return () => clearInterval(timer);
  }, []);

  useLeadChanges((event) => {
    if (event.lead.id === leadId) setReload((n) => n + 1);
  });
  useCallChanges((event) => {
    if (event.leadId === leadId) setReload((n) => n + 1);
  });

  const lead = load.state === "ready" ? load.check.lead : null;
  const person = lead?.personName?.trim();

  return (
    <section
      aria-labelledby={titleId}
      data-call-outcome-prompt={leadId}
      data-tour="dock-outcome"
      className="max-h-[60dvh] shrink-0 overflow-y-auto border-b border-ruling bg-pad px-3 py-3"
    >
      <div className="flex min-w-0 items-start gap-2">
        <h3 id={titleId} className="min-w-0 flex-1 text-sm leading-snug wrap-break-word">
          <span className="block text-copy">How did the call go?</span>
          <span className="block font-bold" data-call-outcome-lead>
            {lead?.organizationName ?? prompt.label}
          </span>
          {person ? <span className="block text-copy">{person}</span> : null}
        </h3>
        <button
          type="button"
          onClick={onClose}
          data-call-outcome-skip
          className="min-h-10 shrink-0 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
        >
          Skip
        </button>
      </div>
      <div className="mt-2">
        {load.state === "loading" ? (
          <p aria-busy="true" className="text-sm text-copy">
            Loading the lead…
          </p>
        ) : load.state === "gone" ? (
          <p className="text-sm text-copy">This lead isn&apos;t open to you any more (moved to Trash or given to another rep). Skip to close.</p>
        ) : load.state === "error" ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-copy">
            The lead didn&apos;t load.
            <button
              type="button"
              onClick={() => {
                setLoad({ state: "loading" });
                setReload((n) => n + 1);
              }}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 font-semibold text-carbon hover:border-copy"
            >
              Try again
            </button>
          </p>
        ) : (
          <div
            onClickCapture={(event) => {
              if ((event.target as HTMLElement).closest("button")) clickedAt.current = Date.now();
            }}
          >
            <OutcomeButtons
              lead={load.check.lead}
              buttons={CALL_PROMPT_OUTCOMES}
              label={`Outcome of the call with ${load.check.lead.organizationName}`}
              onLogged={() => onClose()}
            />
          </div>
        )}
      </div>
    </section>
  );
}

/** Rule 2: what JustCall's disposition (or another screen) logged, in place of the buttons, until dismissed or the next call. */
export function CallOutcomeResult({ result, onDismiss }: { result: string; onDismiss: () => void }) {
  return (
    <div className="flex min-w-0 shrink-0 items-start gap-2 border-b border-ruling bg-pad px-3 py-2" data-call-outcome-result>
      <p role="status" className="min-w-0 flex-1 text-sm leading-snug wrap-break-word">
        {result}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-chip hover:bg-wash"
      >
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  );
}
