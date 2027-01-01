"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { assignUnassignedBatchAction, previewAssignUnassignedAction } from "@/app/actions/lead-rotation";
import { closeDialogOf, Modal } from "@/components/workspace/modal";
import { useToast } from "@/components/workspace/toasts";
import { assignQuestion, leadsText, repsText, skippedText, type AssignPreview, type AssignSkipped } from "@/lib/lead-rotation";

/**
 * "Assign unassigned leads" on the Organizations list (unit 3.3; done rule
 * docs/done/lead-assignment.md 1). Admins only: the page shows it to admins,
 * and every action behind it calls `requireAdmin()`. It asks first ("Assign
 * 143 unassigned leads to 4 reps?", with what is left alone), then runs the
 * assignment rules batch by batch (one server action each, so no request
 * outlives its action however many leads there are), and says what happened.
 */

const DIALOG_CLASS =
  "m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none animate-rise rounded-panel bg-sheet p-0 text-carbon";

const SECONDARY =
  "inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy";
const PRIMARY =
  "inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";

export function AssignUnassignedButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={SECONDARY} data-assign-unassigned data-tour="org-assign-unassigned">
        Assign unassigned leads
      </button>
      {open ? <AssignDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

type Tally = { repId: string; repName: string; count: number }[];

type Phase =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; preview: AssignPreview }
  | { state: "running"; preview: AssignPreview; assigned: number }
  | { state: "done"; assigned: Tally; skipped: AssignSkipped | null; noReps: boolean; error: string | null };

function AssignDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>({ state: "loading" });
  // Closed while it runs: stop after the batch in progress (what it assigned is saved).
  const closed = useRef(false);

  useEffect(() => {
    closed.current = false;
    let current = true;
    previewAssignUnassignedAction().then(
      (result) => {
        if (!current) return;
        setPhase(result.ok ? { state: "ready", preview: result.data } : { state: "error", message: result.error });
      },
      () => {
        if (current) setPhase({ state: "error", message: "The unassigned leads couldn't be counted. Check your connection and try again." });
      },
    );
    return () => {
      current = false;
      closed.current = true;
    };
  }, []);

  async function run(preview: AssignPreview) {
    setPhase({ state: "running", preview, assigned: 0 });
    const tally = new Map<string, { repId: string; repName: string; count: number }>();
    let total = 0;
    let changed = 0;
    let after: string | null = null;
    const finish = (skipped: AssignSkipped | null, noReps: boolean, error: string | null) =>
      setPhase({
        state: "done",
        assigned: [...tally.values()].sort((a, b) => b.count - a.count || a.repName.localeCompare(b.repName)),
        skipped: skipped ? { ...skipped, changed } : null,
        noReps,
        error,
      });
    for (;;) {
      if (closed.current) {
        toast({ message: `Stopped after assigning ${leadsText(total)}. Press Assign unassigned leads again for the rest.` });
        return;
      }
      let result: Awaited<ReturnType<typeof assignUnassignedBatchAction>>;
      try {
        result = await assignUnassignedBatchAction(after);
      } catch {
        result = { ok: false, error: "The assignment stopped. What was assigned before is saved; press the button again for the rest." };
      }
      if (!result.ok) {
        finish(null, false, result.error);
        return;
      }
      const batch = result.data;
      for (const a of batch.assigned) {
        const entry = tally.get(a.repId) ?? { repId: a.repId, repName: a.repName, count: 0 };
        entry.count += a.count;
        tally.set(a.repId, entry);
        total += a.count;
      }
      changed += batch.changed;
      if (batch.next === null) {
        finish(batch.skipped, batch.noReps, null);
        return;
      }
      after = batch.next;
      setPhase({ state: "running", preview, assigned: total });
    }
  }

  const title = "Assign unassigned leads";
  const busy = phase.state === "running";
  return (
    <Modal label={title} onClose={onClose} className={DIALOG_CLASS}>
      <div className="p-5" data-assign-dialog={phase.state}>
        <h2 className="text-xl leading-tight font-bold">{title}</h2>

        {phase.state === "loading" ? (
          <p className="mt-3 text-[0.9375rem] text-copy" aria-busy="true">
            Counting unassigned leads…
          </p>
        ) : null}

        {phase.state === "error" ? (
          <p role="alert" className="mt-3 rounded-chip border border-stop bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold wrap-break-word">
            {phase.message}
          </p>
        ) : null}

        {phase.state === "ready" || phase.state === "running" ? <Question preview={phase.preview} /> : null}

        {phase.state === "running" ? (
          <p role="status" className="mt-3 text-[0.9375rem] font-semibold" aria-busy="true">
            Assigning… {leadsText(phase.assigned)} so far.
          </p>
        ) : null}

        {phase.state === "done" ? <Result phase={phase} /> : null}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={(event) => closeDialogOf(event.currentTarget)} className={SECONDARY}>
            {phase.state === "done" ? "Close" : busy ? "Stop" : "Cancel"}
          </button>
          {phase.state === "ready" && phase.preview.eligible > 0 && phase.preview.reps > 0 ? (
            <button type="button" onClick={() => void run(phase.preview)} className={PRIMARY} data-assign-confirm>
              Assign {leadsText(phase.preview.eligible)}
            </button>
          ) : null}
          {busy ? (
            <button type="button" disabled className={PRIMARY}>
              Assigning…
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

function Question({ preview }: { preview: AssignPreview }) {
  const left = skippedText(preview.skipped);
  if (preview.reps === 0) {
    return (
      <p className="mt-3 rounded-panel border border-dashed border-ruling px-4 py-3 text-[0.9375rem] leading-relaxed">
        Nobody is in the lead rotation, so there is no one to give {leadsText(preview.eligible)} to. Put reps in on{" "}
        <Link href="/settings#lead-rotation" className="font-semibold underline underline-offset-2">
          Settings → Lead rotation
        </Link>{" "}
        first.
      </p>
    );
  }
  if (preview.eligible === 0) {
    return (
      <p className="mt-3 text-[0.9375rem] leading-relaxed" data-assign-question>
        There are no unassigned leads to give out.
        {left ? ` Left alone as they are: ${left}.` : ""}
      </p>
    );
  }
  return (
    <>
      <p className="mt-3 text-lg leading-snug font-semibold wrap-break-word" data-assign-question>
        {assignQuestion(preview)}
      </p>
      <p className="mt-2 text-[0.9375rem] leading-relaxed wrap-break-word text-copy">
        Round-robin: each lead goes to whoever in the rotation received one longest ago ({preview.repNames.join(", ")}). Only
        the rep changes. Each rep is told on their bell (not you, for any that come to you).
      </p>
      {left ? (
        <p className="mt-2 text-[0.9375rem] leading-relaxed wrap-break-word" data-assign-skipped>
          <span className="font-semibold">Left unassigned:</span> {left}.
        </p>
      ) : null}
    </>
  );
}

function Result({ phase }: { phase: Extract<Phase, { state: "done" }> }) {
  const total = phase.assigned.reduce((sum, a) => sum + a.count, 0);
  const left = phase.skipped ? skippedText(phase.skipped) : null;
  return (
    <div className="mt-3" data-assign-result>
      {phase.error ? (
        <p role="alert" className="rounded-chip border border-stop bg-stop-wash px-3 py-2 text-[0.9375rem] font-semibold wrap-break-word">
          {phase.error}
        </p>
      ) : null}
      {phase.noReps ? (
        <p role="status" className="text-[0.9375rem] leading-relaxed">
          Nobody is in the lead rotation any more, so nothing more was assigned.
        </p>
      ) : null}
      <p role="status" className="mt-2 text-lg leading-snug font-semibold">
        {total ? `Assigned ${leadsText(total)} to ${repsText(phase.assigned.length)}.` : "No leads were assigned."}
      </p>
      {phase.assigned.length ? (
        <ul className="mt-2 divide-y divide-ruling rounded-panel border border-ruling">
          {phase.assigned.map((a) => (
            <li key={a.repId} className="flex items-baseline justify-between gap-3 px-3 py-2 text-[0.9375rem]">
              <span className="min-w-0 wrap-break-word">{a.repName}</span>
              <span className="shrink-0 font-semibold tabular-nums">{a.count.toLocaleString("en-US")}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {left ? (
        <p className="mt-3 text-[0.9375rem] leading-relaxed wrap-break-word" data-assign-skipped>
          <span className="font-semibold">Skipped and left unassigned:</span> {left}.
        </p>
      ) : null}
    </div>
  );
}
