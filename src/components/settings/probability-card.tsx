"use client";

import { startTransition, useId, useState } from "react";
import { saveStatusProbabilitiesAction } from "@/app/actions/deal";
import { useToast } from "@/components/workspace/toasts";
import { isProbabilityEditable, parseProbabilities, PROBABILITY_STATUSES, WON_STATUSES, type ProbabilityCardView } from "@/lib/deal";
import { STATUS_META } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { formatEasternMoment } from "@/lib/time";
import { StatusLamp } from "@/components/leads/status";

/**
 * Settings → "Probability by status" (unit 4.1, done rule reporting.md 2;
 * admins only: the page decides and the action checks again). Every status
 * with its % (whole numbers, 0–100). A lead's probability is its status's %,
 * read when the lead is shown, so saving here changes every lead's weighted
 * value at once. Not interested, Closed for now and Do not call are never
 * counted in forecasts (rule 3), so theirs stays 0% and can't be edited.
 * Won (unit 4.1b) always counts at 100% (the value is the amount won), so
 * its row is fixed too.
 */
export function ProbabilityCard({ initial }: { initial: ProbabilityCardView }) {
  const id = useId();
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [values, setValues] = useState<Record<string, string>>(() => textValues(initial));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ status: LeadStatus | null; message: string } | null>(null);
  const changes = Object.fromEntries(
    PROBABILITY_STATUSES.filter((s) => isProbabilityEditable(s) && normalise(values[s]) !== String(saved.percents[s])).map((s) => [s, values[s]]),
  );
  const changed = Object.keys(changes).length > 0;

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseProbabilities(changes);
    if (!parsed.ok) {
      setProblem({ status: parsed.status, message: parsed.error });
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveStatusProbabilitiesAction>>;
      try {
        result = await saveStatusProbabilitiesAction(changes);
      } catch {
        result = { ok: false, error: "The probabilities weren't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setSaved(result.data.view);
      setValues(textValues(result.data.view));
      toast({
        message: result.data.changed.length ? `Probabilities saved: ${result.data.changed.join(", ")}.` : "Nothing to save: those were already the probabilities.",
      });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-probability-card>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Probability by status
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        How likely a lead in each status is to close. A lead&apos;s probability is its status&apos;s %, and its weighted value is
        its deal value × that %. Reps don&apos;t set it per lead. Saving here changes every lead&apos;s weighted value at once.
      </p>
      <form onSubmit={onSubmit} noValidate aria-label="Probability by status" className="mt-3 space-y-3">
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-stop">
            {problem.message}
          </p>
        ) : null}
        <ul className="divide-y divide-ruling border-y border-ruling">
          {PROBABILITY_STATUSES.map((status) => {
            const editable = isProbabilityEditable(status);
            const won = WON_STATUSES.has(status);
            const inputId = `${id}-${status}`;
            return (
              <li key={status} className="flex min-h-12 items-center justify-between gap-3 py-1.5" data-probability-row={status}>
                <label htmlFor={editable ? inputId : undefined} className="flex min-w-0 items-center gap-2 text-[0.9375rem]">
                  <StatusLamp status={status} />
                  <span className="min-w-0">
                    {STATUS_META[status].label}
                    {editable ? null : (
                      <span className="block text-xs text-copy">{won ? "Always 100%: the value is the amount won" : "Never counted in forecasts"}</span>
                    )}
                  </span>
                </label>
                {editable ? (
                  <span className="flex shrink-0 items-center gap-1">
                    <input
                      id={inputId}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={3}
                      value={values[status]}
                      aria-invalid={problem?.status === status ? true : undefined}
                      onChange={(event) => setValues((v) => ({ ...v, [status]: event.target.value }))}
                      className={`block min-h-11 w-16 rounded-chip border bg-sheet px-2 text-right text-base tabular-nums ${
                        problem?.status === status ? "border-stop" : "border-ruling"
                      }`}
                      data-probability-input={status}
                    />
                    <span aria-hidden="true" className="text-copy">
                      %
                    </span>
                  </span>
                ) : (
                  <span className="shrink-0 pr-5 text-base text-copy tabular-nums" data-probability-fixed={status}>
                    {saved.percents[status]}%
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        <p className="text-xs leading-relaxed text-copy">
          The CRM has no Contacted or Proposal sent status, so those aren&apos;t listed. Whole numbers from 0 to 100.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button
            type="submit"
            disabled={busy || !changed}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            {busy ? "Saving" : "Save probabilities"}
          </button>
          <p className="text-sm text-copy" data-probability-last>
            {saved.lastChange
              ? `Last changed ${formatEasternMoment(saved.lastChange.at)}${saved.lastChange.byName ? ` by ${saved.lastChange.byName}` : ""}.`
              : "The defaults: no one has changed them yet."}
          </p>
        </div>
      </form>
    </section>
  );
}

/** "050", " 50 %" and "50" are the same %; anything else is compared as typed (the save reports the problem). */
function normalise(text: string): string {
  const t = text.trim().replace(/%$/, "").trim();
  return /^\d{1,3}$/.test(t) ? String(Number(t)) : text.trim();
}

function textValues(view: ProbabilityCardView): Record<string, string> {
  return Object.fromEntries(PROBABILITY_STATUSES.map((s) => [s, String(view.percents[s])]));
}
