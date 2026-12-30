"use client";

import { startTransition, useCallback, useState } from "react";
import { exportToJustCallAction } from "@/app/actions/justcall";
import { describeJustCallExport, skipText, type JustCallExportResult } from "@/lib/justcall-export";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { OutreachRemovals } from "@/lib/outreach-removals";
import { RemovalStatusLine, useRefreshOnRemoval } from "@/components/leads/outreach-removal";
import { AddToDialerButton, DialerCampaignLines } from "@/components/leads/sales-dialer";
import type { DialerCampaignView } from "@/lib/sales-dialer";
import { formatEasternMoment } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * Export to JustCall (unit 2.4) on screens: the action with its toast, the
 * "In JustCall" mark, the record's and slide-over's JustCall row, and the
 * result panel the bulk bar opens. The server decides what is sent: it
 * refuses do-not-call and paused leads whatever these show (done rules 2 and
 * 5); the screens just don't offer the button for them.
 */

/** Runs an export from this tab and applies the exported leads at once. */
export function useJustCallExport() {
  const toast = useToast();
  const local = useLocalChanges();
  return useCallback(
    async (leadIds: string[]): Promise<ActionResult<JustCallExportResult>> => {
      leadIds.forEach((id) => local.begin(id));
      const result = await exportToJustCallAction(leadIds);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return result;
      }
      result.data.leads.forEach(local.apply);
      return result;
    },
    [local, toast],
  );
}

/** A small mark for lead rows that are in JustCall. */
export function JustCallMark({ exportedAt }: { exportedAt: string }) {
  return (
    <span
      data-justcall-mark
      title={`In JustCall since ${formatEasternMoment(exportedAt)}`}
      className="inline-flex items-center rounded-chip border border-ruling px-1.5 py-0.5 text-2xs font-semibold text-copy"
    >
      In JustCall
    </span>
  );
}

type RowLead = Pick<LeadSummary, "id" | "organizationName" | "phone" | "outreachBlock" | "justcallExportedAt"> & {
  canEdit: boolean;
  /** Unit 2.12: the latest removal from JustCall, and whether the viewer may retry a failed one. */
  outreachRemovals?: OutreachRemovals;
  canRetryRemovals?: boolean;
  /** Unit 2.16: the Sales Dialer campaigns the CRM put it in. */
  dialerCampaigns?: DialerCampaignView[];
};

/**
 * The JustCall row's value on the record and the slide-over: "In JustCall
 * since Dec 20, 2026, 3:10 PM ET" once exported, and the Export (or Update)
 * button for leads the person may work that have a phone and may be contacted.
 * Unit 2.12: a do-not-call, paused or trashed lead is taken out of JustCall
 * by the CRM; the row says "Being removed from JustCall…", the failure (with
 * Retry for admins) or "Not in JustCall" once it is gone.
 */
export function JustCallValue({ lead, onExported }: { lead: RowLead; onExported?: () => void }) {
  const exportLeads = useJustCallExport();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  useRefreshOnRemoval(lead.id);
  const blocked = lead.outreachBlock !== null;
  const since = lead.justcallExportedAt ? `In JustCall since ${formatEasternMoment(lead.justcallExportedAt)}` : null;
  const stored = lead.outreachRemovals?.justcall ?? null;
  // A done removal speaks only while the lead isn't in JustCall again (exported since).
  const removal = stored && (stored.status !== "done" || !since) ? stored : null;
  // Unit 2.16: the same for the Sales Dialer campaigns (a done one only while it is in none again).
  const dialerCampaigns = lead.dialerCampaigns ?? [];
  const storedDialer = lead.outreachRemovals?.sales_dialer ?? null;
  const dialerRemoval = storedDialer && (storedDialer.status !== "done" || !dialerCampaigns.length) ? storedDialer : null;

  let hint: string | null = null;
  if (blocked) {
    hint =
      lead.outreachBlock === "do_not_call"
        ? "Do not call: the CRM won't send it to JustCall."
        : "Outreach paused: it can't be sent to JustCall until the Review item is resolved.";
    // Blocked before the CRM removed contacts (unit 2.12), and not queued since.
    if (since && !removal) {
      hint += " It is still in JustCall: an admin can queue its removal on Settings → Leaving outreach, or remove it in JustCall.";
    }
  } else if (!lead.phone) {
    hint = "Add a phone number to send it to JustCall.";
  }
  const canExport = !blocked && Boolean(lead.phone) && lead.canEdit;

  const run = () => {
    setBusy(true);
    startTransition(async () => {
      const result = await exportLeads([lead.id]);
      setBusy(false);
      if (!result.ok) return;
      const [item] = result.data.items;
      if (item?.outcome === "exported") toast({ message: `Exported ${lead.organizationName} to JustCall.` });
      else if (item?.outcome === "updated") toast({ message: `Updated ${lead.organizationName} in JustCall.` });
      else toast({ message: `${lead.organizationName} wasn't sent: ${item ? skipText(item) : "unknown reason"}.`, tone: "error" });
      if (item && item.outcome !== "skipped") onExported?.();
    });
  };

  return (
    <span className="flex flex-col gap-2" data-justcall-row>
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className={since ? "" : "text-copy"} data-justcall-since={lead.justcallExportedAt ?? undefined}>
          {since ?? (removal?.status === "done" ? "Not in JustCall" : "Not in JustCall yet")}
        </span>
        {canExport ? (
          <span className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={run}
              className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
            >
              {busy ? "Sending to JustCall" : since ? "Update in JustCall" : "Export to JustCall"}
            </button>
            {/* Unit 2.16: exports first if needed, then adds the number to the campaign picked. */}
            {lead.dialerCampaigns ? (
              <AddToDialerButton leadId={lead.id} organizationName={lead.organizationName} onAdded={onExported} />
            ) : null}
          </span>
        ) : null}
      </span>
      <DialerCampaignLines campaigns={dialerCampaigns} />
      <RemovalStatusLine removal={removal} place="JustCall" canRetry={Boolean(lead.canRetryRemovals)} onRetried={onExported} />
      <RemovalStatusLine removal={dialerRemoval} place="Sales Dialer" canRetry={Boolean(lead.canRetryRemovals)} onRetried={onExported} />
      {hint ? <span className="text-sm text-copy">{hint}</span> : null}
    </span>
  );
}

/**
 * What a bulk export did: the counts, why it stopped early (if it did) and
 * each lead that wasn't sent with the reason. Wraps on phones.
 */
export function JustCallExportPanel({ result, onClose }: { result: JustCallExportResult; onClose: () => void }) {
  const skipped = result.items.filter((i) => i.outcome === "skipped");
  return (
    <section
      aria-label="Export to JustCall result"
      data-justcall-result
      className="mt-3 rounded-panel border border-ruling bg-sheet p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 font-semibold break-words" role="status">
          {describeJustCallExport(result)}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="min-h-10 shrink-0 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash"
        >
          Close
        </button>
      </div>
      {result.stopped ? <p className="mt-2 text-sm font-semibold break-words text-stop">{result.stopped}</p> : null}
      {skipped.length ? (
        <ul className="mt-3 divide-y divide-ruling border-y border-ruling text-[0.9375rem]">
          {skipped.map((item) => (
            <li key={item.leadId} className="py-2" data-justcall-skipped={item.reason ?? undefined}>
              <span className="font-semibold break-words">{item.organizationName ?? "A lead you can't see"}</span>
              <span className="block text-sm break-words text-copy">{skipText(item)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-2 text-sm text-copy">
        Do-not-call leads, and leads paused because their phone matches one, are never sent to JustCall.
      </p>
    </section>
  );
}
