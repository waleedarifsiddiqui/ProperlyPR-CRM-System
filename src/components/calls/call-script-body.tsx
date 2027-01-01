"use client";

import { startTransition, useEffect, useId, useState } from "react";
import { saveScriptTicksAction } from "@/app/actions/call-scripts";
import type { ScriptForCall } from "@/lib/call-scripts";

/**
 * Unit 3.11 (docs/done/call-scripts.md rule 2): a call script as the rep
 * reads it during a call: the opener, the qualifying questions as tick
 * boxes, and the objection answers folded away. Used beside the dock
 * (src/components/dock/call-script-panel.tsx) and in the record's "Script"
 * disclosure (src/components/leads/call-script-disclosure.tsx).
 *
 * Ticks save as they are made: each change waits `SAVE_DELAY_MS` for the next
 * one, then the whole set goes to `saveScriptTicksAction` (one request at a
 * time; changes made meanwhile follow). The first save creates the sheet
 * with the script and step as they were loaded when the call started
 * (`data.script.id`, `data.step`); later saves go to that sheet. A change
 * still waiting when the panel closes (the call ended) is sent at once. A
 * failed save says so, with Try again; the boxes keep what was ticked.
 *
 * When the person already has a sheet for this call, its questions (as they
 * were shown at the first tick) are the ones listed, with its ticks.
 */

const SAVE_DELAY_MS = 600;

type SaveState = { state: "idle" } | { state: "saving" } | { state: "saved" } | { state: "error"; message: string };

export function CallScriptBody({
  data,
  callSid,
  from = "record",
  onTicked,
}: {
  data: ScriptForCall;
  /** The dialer's call id (the dock); null on the record. */
  callSid: string | null;
  /** The dock or the record (the dock never resumes a sheet ticked on the record). */
  from?: "dock" | "record";
  /** After the first tick (the record stops reloading the script under the rep). */
  onTicked?: () => void;
}) {
  const id = useId();
  const script = data.script;
  const questions = data.sheet?.snapshot.questions ?? script?.questions ?? [];
  const [ticked, setTicked] = useState<string[]>(data.sheet?.ticked ?? []);
  const [save, setSave] = useState<SaveState>(data.sheet ? { state: "saved" } : { state: "idle" });

  const [saver] = useState(() =>
    createTickSaver({ leadId: data.leadId, callSid, from, scriptId: script?.id ?? "", step: data.step }, data.sheet?.id ?? null, setSave),
  );

  // The call ended (or the panel closed) with a change still waiting: send it now.
  useEffect(() => {
    saver.open();
    return () => saver.close();
  }, [saver]);

  const toggle = (questionId: string, on: boolean) => {
    const next = on ? [...new Set([...ticked, questionId])] : ticked.filter((t) => t !== questionId);
    setTicked(next);
    onTicked?.();
    saver.schedule(next);
  };

  const canTick = data.canTick && (script !== null || data.sheet !== null);
  const asked = questions.filter((q) => ticked.includes(q.id)).length;

  return (
    <div className="min-w-0 text-sm leading-snug" data-call-script-body>
      {script?.opener ? (
        <div>
          <h4 className="text-xs font-semibold tracking-wide text-copy uppercase">Opener</h4>
          <p className="mt-1 wrap-break-word whitespace-pre-line" data-call-script-opener>
            {script.opener}
          </p>
        </div>
      ) : null}
      {questions.length ? (
        <fieldset className={`m-0 min-w-0 border-0 p-0 ${script?.opener ? "mt-3" : ""}`} data-call-script-questions>
          <legend className="text-xs font-semibold tracking-wide text-copy uppercase">
            Questions <span className="font-normal normal-case">({asked} of {questions.length} asked)</span>
          </legend>
          <ul className="mt-1 flex flex-col">
            {questions.map((q) => {
              const on = ticked.includes(q.id);
              return (
                <li key={q.id}>
                  <label className={`flex min-h-10 min-w-0 items-start gap-2.5 py-1.5 ${canTick ? "cursor-pointer" : ""}`}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!canTick}
                      onChange={(event) => toggle(q.id, event.target.checked)}
                      data-call-script-question={q.id}
                      className="mt-0.5 size-5 shrink-0 accent-focus"
                    />
                    <span className={`min-w-0 wrap-break-word ${on ? "text-copy line-through decoration-1" : ""}`}>{q.text}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ) : null}
      {script?.objections.length ? (
        <details className="group mt-3" data-call-script-objections>
          <summary className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 font-semibold">
            <Chevron />
            Objections ({script.objections.length})
          </summary>
          <ul className="mt-1 flex flex-col gap-1">
            {script.objections.map((o, i) => (
              <li key={i}>
                <details className="group/objection rounded-chip border border-ruling bg-sheet px-2.5">
                  <summary className="flex min-h-10 cursor-pointer items-center gap-1.5 py-1.5 font-semibold wrap-break-word">
                    <Chevron nested />
                    <span className="min-w-0">“{o.objection}”</span>
                  </summary>
                  <p className="pb-2 wrap-break-word whitespace-pre-line">{o.answer}</p>
                </details>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {questions.length ? (
        <p role="status" id={`${id}-save`} className="mt-2 text-xs text-copy" data-call-script-save={save.state}>
          {!data.canTick ? (
            "Only the lead's rep or an admin can tick these."
          ) : save.state === "saving" ? (
            "Saving…"
          ) : save.state === "saved" ? (
            "Saved on this call."
          ) : save.state === "error" ? (
            <span className="font-semibold text-stop">
              {save.message}{" "}
              <button type="button" onClick={() => saver.send()} className="min-h-9 underline underline-offset-2">
                Try again
              </button>
            </span>
          ) : (
            "Tick each question as you ask it. Ticks save by themselves."
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The save queue behind the tick boxes, outside React's state: one request at
 * a time, the newest set of ticks waiting behind it, a debounce before each.
 */
function createTickSaver(
  base: { leadId: string; callSid: string | null; from: "dock" | "record"; scriptId: string; step: ScriptForCall["step"] },
  firstSheetId: string | null,
  report: (state: SaveState) => void,
) {
  let sheetId = firstSheetId;
  let pending: string[] | null = null;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let live = true;
  const tell = (state: SaveState) => {
    if (live) report(state);
  };

  function send() {
    clearTimeout(timer);
    if (inFlight || pending === null) return;
    const next = pending;
    pending = null;
    inFlight = true;
    tell({ state: "saving" });
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveScriptTicksAction>>;
      try {
        result = await saveScriptTicksAction({ ...base, sheetId, ticked: next });
      } catch {
        result = { ok: false, error: "The ticks weren't saved. Check your connection." };
      }
      inFlight = false;
      if (result.ok) {
        sheetId = result.data.sheetId;
        if (pending !== null) send();
        else tell({ state: "saved" });
      } else {
        // Kept for Try again (unless a newer change is already waiting).
        if (pending === null) pending = next;
        tell({ state: "error", message: result.error });
      }
    });
  }

  return {
    send,
    schedule(next: string[]) {
      pending = next;
      clearTimeout(timer);
      timer = setTimeout(send, SAVE_DELAY_MS);
    },
    open() {
      live = true;
    },
    close() {
      live = false;
      if (pending !== null && !inFlight) send();
    },
  };
}

function Chevron({ nested = false }: { nested?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      className={`size-3 shrink-0 transition-transform ${nested ? "group-open/objection:rotate-90" : "group-open:rotate-90"}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
    >
      <path d="M4.5 3l3 3-3 3" />
    </svg>
  );
}
