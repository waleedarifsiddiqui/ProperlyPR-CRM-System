"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { decisionSummaryAction } from "@/app/actions/decision-list";
import { DECISION_REASON_LABELS, DECISION_REASONS, decisionsHref, type DecisionCounts, type DecisionOwner } from "@/lib/decision-list";
import { useLeadChanges, useTaskChanges } from "@/components/workspace/live";

type Load = { state: "loading" } | { state: "failed"; error: string } | { state: "ready"; owner: DecisionOwner; counts: DecisionCounts };

/**
 * Unit 8.2 (rep-workflow-fixes.md section 2, point 1): "My leads needing a
 * decision" on Today. The person's own leads without a next step, counted by
 * reason ("Previously called · Nothing scheduled" first); each count opens
 * the decision list narrowed to it, so a rep reaches their own subset
 * directly, never through the unmatched-call queue. An admin's Everyone view
 * shows the team's counts. Read only: nothing here schedules, dials or
 * changes a lead.
 *
 * The counts load after Today (a Server Action) and again when a lead or task
 * changes anywhere, so they follow a decision saved on another screen. While
 * loading, or after a failed load, no number is shown (never a false zero),
 * and a failure offers Retry.
 */
export function MyLeadsNeedingDecision({ everyone = false }: { everyone?: boolean }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const seq = useRef(0);

  const fetchCounts = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const result = await decisionSummaryAction(everyone);
      if (mine !== seq.current) return;
      setLoad(result.ok ? { state: "ready", owner: result.data.owner, counts: result.data.counts } : { state: "failed", error: result.error });
    } catch {
      if (mine === seq.current) setLoad({ state: "failed", error: "The counts couldn't be loaded." });
    }
  }, [everyone]);

  useEffect(() => {
    // Loads once Today is on screen (and again when its scope changes).
    const timer = setTimeout(() => void fetchCounts(), 0);
    return () => clearTimeout(timer);
  }, [fetchCounts]);

  // A decision saved anywhere (this tab or another) moves the counts.
  const later = useRef<ReturnType<typeof setTimeout> | null>(null);
  const soon = useCallback(() => {
    if (later.current) clearTimeout(later.current);
    later.current = setTimeout(() => void fetchCounts(), 400);
  }, [fetchCounts]);
  useLeadChanges(soon);
  useTaskChanges(soon);
  useEffect(() => () => {
    if (later.current) clearTimeout(later.current);
  }, []);

  const title = everyone ? "Team leads needing a decision" : "My leads needing a decision";
  const owner: DecisionOwner = everyone ? "all" : "me";
  return (
    <section aria-labelledby="my-decisions-title" className="mt-6 rounded-panel bg-sheet p-4 sm:p-5" data-today-decisions={owner}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="my-decisions-title" className="text-lg font-bold">
          {title}{" "}
          {load.state === "ready" ? (
            <span data-decision-total={load.counts.total} className="tabular-nums">
              ({load.counts.total})
            </span>
          ) : null}
        </h2>
        <Link href={decisionsHref({ owner })} className="min-h-9 text-sm font-semibold underline underline-offset-2" data-decision-open>
          Open the list
        </Link>
      </div>
      <p className="mt-1 text-sm text-copy">
        Leads with nothing scheduled and no next step. Choose the next action for each: schedule a follow-up, assign it, or close it with a reason.
      </p>
      {load.state === "loading" ? (
        <p className="mt-2 text-sm text-copy" aria-busy="true">
          Loading the counts…
        </p>
      ) : load.state === "failed" ? (
        <p className="mt-2 text-sm text-stop" role="alert">
          {load.error}{" "}
          <button type="button" onClick={() => void fetchCounts()} className="min-h-9 font-semibold underline underline-offset-2">
            Retry
          </button>
        </p>
      ) : load.counts.total === 0 ? (
        <p className="mt-2 text-sm" data-decision-empty>
          Nothing needs a decision{everyone ? "" : " on your leads"}.
        </p>
      ) : (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label={title}>
          {DECISION_REASONS.filter((r) => r === "attempted" || load.counts.byReason[r] > 0).map((reason) => (
            <li key={reason}>
              <Link
                href={decisionsHref({ owner, reason })}
                data-decision-reason={reason}
                data-decision-count={load.counts.byReason[reason]}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-chip border border-ruling px-3 text-sm hover:border-copy"
              >
                {DECISION_REASON_LABELS[reason]} <span className="font-semibold tabular-nums">{load.counts.byReason[reason]}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
