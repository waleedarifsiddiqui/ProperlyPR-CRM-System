"use client";

import { useEffect, useState } from "react";
import type { ScriptForCall } from "@/lib/call-scripts";
import { CallScriptBody } from "@/components/calls/call-script-body";
import { useDialerDockView } from "@/components/dialer/dialer-dock";
import { useLeadChanges } from "@/components/workspace/live";

/**
 * Unit 3.11 (docs/done/call-scripts.md rule 2; open question 834): the
 * "Script" disclosure under the lead's outcome buttons, on the record and in
 * the slide-over, for calls the CRM can't see live: JustCall's own window,
 * the JustCall app on a phone, a Sales Dialer campaign. The same script the
 * dock would show for a call to this lead now (GET /api/dock/script, which
 * checks the person may see the lead), with the same tick boxes. The ticks
 * go on the person's sheet for this lead with no call id; the sheet is
 * picked up again for two hours (a reload keeps the ticks) and attached to
 * the call JustCall reports whose time overlaps it.
 *
 * While the dock is on a call to this lead, the script is beside the dock;
 * this says so instead of offering a second set of boxes. Nothing is shown
 * to a rep when no script applies; admins see "No script for this step".
 * It loads again when the lead changes (an outcome moves its follow-up to
 * another step), until the person ticks something.
 */
type Load = { state: "loading" } | { state: "ready"; data: ScriptForCall } | { state: "error" };

export function CallScriptDisclosure({ leadId, className = "" }: { leadId: string; className?: string }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const [ticked, setTicked] = useState(false);
  const dock = useDialerDockView();
  const dockCall = dock.state.call;
  const onDock = dockCall !== null && dockCall.phase !== "ended" && dockCall.leadId === leadId;

  useEffect(() => {
    let current = true;
    fetch(`/api/dock/script?${new URLSearchParams({ leadId })}`, { cache: "no-store" })
      .then(async (response) => (response.ok ? ((await response.json()) as ScriptForCall) : null))
      .catch(() => null)
      .then((data) => {
        if (!current) return;
        // A failed look-again keeps what was shown.
        setLoad((previous) => (data ? { state: "ready", data } : previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [leadId, reload]);

  useLeadChanges((event) => {
    if (event.lead.id === leadId && !ticked) setReload((n) => n + 1);
  });

  if (load.state !== "ready") return null;
  const data = load.data;
  const none = data.script === null && data.sheet === null;
  if (none && !data.adminNote) return null;
  const name = data.sheet?.snapshot.scriptName ?? data.script?.name ?? null;
  const stepLabel = data.sheet?.snapshot.stepLabel ?? data.stepLabel;

  return (
    <details className={`group min-w-0 rounded-panel border border-ruling bg-sheet ${className}`} data-call-script-disclosure={none ? "none" : data.matched}>
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          className="size-3 shrink-0 transition-transform group-open:rotate-90"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <path d="M4.5 3l3 3-3 3" />
        </svg>
        <span className="font-semibold">Script</span>
        <span className="min-w-0 truncate text-copy">
          {none ? data.adminNote : `${name}${stepLabel ? ` · ${stepLabel}` : ""}`}
        </span>
      </summary>
      <div className="border-t border-ruling px-3 py-2">
        {none ? (
          <p className="text-sm text-copy">Write one on Settings, under Call scripts.</p>
        ) : onDock ? (
          <p className="text-sm text-copy" data-call-script-on-dock>
            This call&apos;s script is beside the JustCall dialer. Tick the questions there.
          </p>
        ) : (
          <>
            <p className="mb-2 text-xs text-copy">
              For calls made in JustCall&apos;s own window, the JustCall app or a Sales Dialer campaign. The ticks go on the call once
              JustCall reports it.
            </p>
            <CallScriptBody
              key={`${data.script?.id ?? ""}:${data.sheet?.id ?? ""}`}
              data={data}
              callSid={null}
              onTicked={() => setTicked(true)}
            />
          </>
        )}
      </div>
    </details>
  );
}
