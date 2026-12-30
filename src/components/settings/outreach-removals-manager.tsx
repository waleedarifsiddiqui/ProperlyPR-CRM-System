"use client";

import { startTransition, useState } from "react";
import { queueBlockedRemovalsAction, retryOutreachRemovalAction } from "@/app/actions/outreach-removals";
import {
  REMOVAL_STATUS_LABELS,
  REMOVAL_TARGET_LABELS,
  removalReasonText,
  type OutreachRemovalRow,
} from "@/lib/outreach-removals";
import { formatEasternMoment } from "@/lib/time";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { useToast } from "@/components/workspace/toasts";

/**
 * Settings → Leaving outreach for admins (unit 2.12): the latest 50 removals
 * from JustCall and Instantly with their state, Retry on failed ones, and
 * "Queue removals for existing blocked leads" (the back-fill for leads
 * blocked before the CRM removed them by itself). Every action is a Server
 * Action that checks admin rights on the server.
 *
 * Cards on every screen size, so nothing scrolls sideways on a phone.
 */

const PRIMARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

export function OutreachRemovalsManager({ rows }: { rows: OutreachRemovalRow[] }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<string | null>(null);

  const backfill = () => {
    setBusy(true);
    startTransition(async () => {
      const result = await queueBlockedRemovalsAction();
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      const { queued, justcall, instantly, sales_dialer: salesDialer, waiting } = result.data;
      const restarted = waiting
        ? ` ${waiting} ${waiting === 1 ? "removal was" : "removals were"} still waiting to run; ${waiting === 1 ? "it was" : "they were"} started again.`
        : "";
      // Unit 2.16: Sales Dialer campaigns too, when there are any.
      const dialer = salesDialer ? `, ${salesDialer} from Sales Dialer campaigns` : "";
      setReport(
        queued
          ? `Queued ${queued} ${queued === 1 ? "removal" : "removals"}: ${justcall} from JustCall, ${instantly} from Instantly${dialer}. They run now; reload this page in a minute to see how they went.${restarted}`
          : `Nothing new to queue: no blocked lead is still in JustCall, an Instantly campaign or a Sales Dialer campaign, or each one is queued already.${restarted}`,
      );
    });
  };

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="backfill-title" className="rounded-panel bg-sheet px-4 py-4">
        <h2 id="backfill-title" className="text-lg font-bold">
          Leads blocked before this existed
        </h2>
        <p className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
          Leads that were already do not call, paused, in Trash, do not email or Email allowed No when the CRM started
          removing them by itself are still in JustCall or their campaigns. This queues each of them; a lead already queued or taken out isn&apos;t
          queued again, and one whose removal failed is tried again.
        </p>
        <p className="mt-2 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
          It also starts again any removal below that has stayed “Being removed” (a server restart can leave one
          waiting). One that was in the middle of an attempt can be started again 2 minutes after that attempt began.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" onClick={backfill} disabled={busy} className={PRIMARY} data-removal-backfill>
            {busy ? "Queueing…" : "Queue removals for existing blocked leads"}
          </button>
        </div>
        {report ? (
          <p role="status" data-removal-backfill-result className="mt-3 text-[0.9375rem] font-semibold wrap-break-word">
            {report}
          </p>
        ) : null}
      </section>

      <section aria-labelledby="removals-title">
        <h2 id="removals-title" className="text-lg font-bold">
          Latest removals <span className="font-normal text-copy">({rows.length})</span>
        </h2>
        {rows.length === 0 ? (
          <p className="mt-3 rounded-panel border border-dashed border-ruling bg-sheet px-4 py-5 text-[0.9375rem] text-copy">
            The CRM hasn&apos;t had to remove any lead from JustCall or Instantly yet.
          </p>
        ) : (
          <ol aria-label="Latest removals" className="mt-3 divide-y divide-ruling rounded-panel bg-sheet">
            {rows.map((row) => (
              <RemovalRow key={row.id} row={row} />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function RemovalRow({ row }: { row: OutreachRemovalRow }) {
  const toast = useToast();
  const { openLead } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const retry = () => {
    setBusy(true);
    startTransition(async () => {
      const result = await retryOutreachRemovalAction(row.id);
      setBusy(false);
      if (!result.ok) toast({ message: result.error, tone: "error" });
      else toast({ message: `Trying again to remove ${row.organizationName} from ${REMOVAL_TARGET_LABELS[row.target]}.` });
    });
  };
  const tone = row.status === "failed" ? "text-stop" : row.status === "done" ? "" : "text-copy";
  return (
    <li data-removal-row={row.status} data-removal-target={row.target} className="flex flex-col gap-2 px-4 py-3 text-[0.9375rem] sm:flex-row sm:items-start">
      <div className="min-w-0 flex-1">
        <p className="font-semibold wrap-break-word">
          {row.inTrash ? (
            <span>{row.organizationName} (in Trash)</span>
          ) : (
            <button type="button" onClick={() => openLead(row.leadId)} className="text-left underline-offset-2 hover:underline">
              {row.organizationName}
            </button>
          )}{" "}
          <span className="font-normal text-copy">
            · {REMOVAL_TARGET_LABELS[row.target]} · {removalReasonText(row.reason)}
          </span>
        </p>
        <p className={`mt-0.5 font-semibold wrap-break-word ${tone}`}>
          {REMOVAL_STATUS_LABELS[row.status]}
          {row.status === "failed" && row.lastError ? `: ${row.lastError}` : ""}
          {row.status === "queued" && row.attempts > 0 && row.lastError ? ` (attempt ${row.attempts} failed: ${row.lastError})` : ""}
        </p>
        {row.summary ? <p className="mt-0.5 wrap-break-word text-copy">{row.summary}</p> : null}
        <p className="mt-0.5 text-xs text-copy">
          Queued {formatEasternMoment(row.createdAt)}
          {row.requestedByName ? ` by ${row.requestedByName}` : ""}
          {row.finishedAt ? `. Finished ${formatEasternMoment(row.finishedAt)}` : ""}. {row.attempts}{" "}
          {row.attempts === 1 ? "attempt" : "attempts"}.
        </p>
      </div>
      {row.status === "failed" ? (
        <button type="button" onClick={retry} disabled={busy} className={`${SECONDARY} shrink-0 self-start`} data-removal-retry={row.target}>
          {busy ? "Retrying…" : "Retry"}
        </button>
      ) : null}
    </li>
  );
}
