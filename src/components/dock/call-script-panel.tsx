"use client";

import { useEffect, useId, useState } from "react";
import type { ScriptForCall } from "@/lib/call-scripts";
import { CallScriptBody } from "@/components/calls/call-script-body";

/**
 * Unit 3.11 (docs/done/call-scripts.md rule 2): the **Script** panel beside
 * the dock while a call to a known lead is ringing or answered: the call the
 * CRM's Call started (`DockCall.leadId`), or an incoming call whose caller
 * card knows the lead (the only lead with the number, or the one picked;
 * open question 833: the default script then). Loaded once per call from
 * GET /api/dock/script (which checks the person may see the lead); the ticks
 * save on the person's sheet for this lead and call id (`CallScriptBody`).
 *
 * Placement follows the caller card (src/components/dock/inbound-call-card.tsx):
 * inside the dock below `lg`, at most 35% of the screen high (25% during an
 * incoming call, when the caller card above takes up to 35% too) with its own
 * scroll and a Hide / Show toggle that folds it to one line, so JustCall's
 * frame stays reachable; from `lg` beside the dock, to its left (further
 * left when the caller card is there too). Reps see nothing when no script
 * applies; admins see "No script for this step".
 */
type Load = { state: "loading" } | { state: "ready"; data: ScriptForCall } | { state: "error" };

export function CallScriptPanel({
  leadId,
  callSid,
  inbound,
  besideCard,
}: {
  leadId: string;
  callSid: string;
  /** An incoming call: the default script (833). */
  inbound: boolean;
  /** The caller card is beside the dock too (at `lg` the panel goes to its left). */
  besideCard: boolean;
}) {
  const titleId = useId();
  const bodyId = useId();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    let current = true;
    const params = new URLSearchParams({ leadId, from: "dock" });
    if (callSid) params.set("sid", callSid);
    if (inbound) params.set("mode", "inbound");
    fetch(`/api/dock/script?${params}`, { cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as ScriptForCall) : null))
      .catch(() => null)
      .then((data) => {
        if (current) setLoad(data ? { state: "ready", data } : { state: "error" });
      });
    return () => {
      current = false;
    };
  }, [leadId, callSid, inbound, reload]);

  const data = load.state === "ready" ? load.data : null;
  const none = data !== null && data.script === null && data.sheet === null;
  // Reps: nothing at all when no script applies.
  if (none && !data.adminNote) return null;

  const name = data?.sheet?.snapshot.scriptName ?? data?.script?.name ?? null;
  const stepLabel = data?.sheet?.snapshot.stepLabel ?? data?.stepLabel ?? null;
  const position = besideCard
    ? "lg:right-[calc(367px+20rem+2.25rem)] lg:w-[min(20rem,calc(100vw-367px-20rem-3rem))]"
    : "lg:right-[calc(367px+1.5rem)] lg:w-80";

  return (
    <section
      aria-labelledby={titleId}
      data-call-script-panel={data ? (none ? "none" : data.matched) : load.state}
      data-tour="dock-script"
      className={`${besideCard ? "max-h-[25dvh]" : "max-h-[35dvh]"} shrink-0 overflow-y-auto border-b border-ruling bg-sheet text-carbon lg:fixed lg:bottom-[4.25rem] lg:z-40 lg:max-h-[calc(100dvh-5.5rem)] lg:rounded-panel lg:border lg:shadow-[0_12px_40px_rgb(18_21_49/0.28)] ${position}`}
    >
      <div className="sticky top-0 z-10 flex min-w-0 items-start gap-2 border-b border-ruling bg-sheet px-3 py-2">
        <h3 id={titleId} className="min-w-0 flex-1 text-sm leading-snug">
          <span className="block text-copy">Script{stepLabel ? ` · ${stepLabel}` : ""}</span>
          <span className="block font-bold wrap-break-word" data-call-script-name>
            {load.state === "loading"
              ? "Loading the script…"
              : load.state === "error"
                ? "Couldn't load the script"
                : none
                  ? data?.adminNote
                  : name}
          </span>
        </h3>
        {data && !none ? (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls={bodyId}
            className="min-h-9 shrink-0 rounded-chip border border-ruling bg-sheet px-2.5 text-sm font-semibold hover:border-copy"
          >
            {open ? "Hide" : "Show"}
          </button>
        ) : load.state === "error" ? (
          <button
            type="button"
            onClick={() => {
              setLoad({ state: "loading" });
              setReload((n) => n + 1);
            }}
            className="min-h-9 shrink-0 rounded-chip border border-ruling bg-sheet px-2.5 text-sm font-semibold hover:border-copy"
          >
            Try again
          </button>
        ) : null}
      </div>
      {data && !none ? (
        <div id={bodyId} hidden={!open} className="px-3 py-2">
          <CallScriptBody data={data} callSid={callSid || null} from="dock" />
        </div>
      ) : null}
    </section>
  );
}
