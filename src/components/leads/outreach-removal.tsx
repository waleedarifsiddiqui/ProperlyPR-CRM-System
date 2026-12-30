"use client";

import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { retryOutreachRemovalAction } from "@/app/actions/outreach-removals";
import { removalReasonText, sharedWithText, type OutreachRemovalView } from "@/lib/outreach-removals";
import { formatEasternMoment } from "@/lib/time";
import { useLeadChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * Unit 2.12, "Leaving outreach automatically", on the record and the
 * slide-over: the JustCall and Instantly rows say when the CRM is taking the
 * lead out ("Being removed from JustCall…"), when it couldn't (in red, with
 * Retry for admins), and when it did. The server decides; this only shows it.
 */

/** Changes after which the record's server data (removals, Sales Dialer campaigns) is read again. */
const REFRESH_KINDS = new Set(["outreach_removed", "dialer_campaign_added", "dialer_campaign_removed"]);

/**
 * The page's server data (the removal's state; since unit 2.16 the Sales
 * Dialer campaigns too) is read again when the CRM records a removal on this
 * lead, or someone adds it to a Sales Dialer campaign, from this tab's change
 * or anyone's.
 */
export function useRefreshOnRemoval(leadId: string) {
  const router = useRouter();
  useLeadChanges((event) => {
    if (event.lead.id === leadId && REFRESH_KINDS.has(event.change.kind)) router.refresh();
  });
}

/** Admins' Retry on a failed removal: queued again and run after the answer. */
export function RemovalRetryButton({ removal, place, onRetried }: { removal: OutreachRemovalView; place: string; onRetried?: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const retry = () => {
    setBusy(true);
    startTransition(async () => {
      const result = await retryOutreachRemovalAction(removal.id);
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: `Trying again to remove it from ${place}.` });
      onRetried?.();
    });
  };
  return (
    <button
      type="button"
      disabled={busy}
      onClick={retry}
      data-removal-retry={removal.target}
      className="inline-flex min-h-10 items-center self-start rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash disabled:opacity-60"
    >
      {busy ? "Retrying…" : "Retry"}
    </button>
  );
}

/**
 * The removal's line under the JustCall or Instantly row: queued, failed
 * (red, Retry for admins) or done ("Removed from JustCall Dec 21, 2026,
 * 3:10 PM ET: marked do not call."). Null when there is nothing to say.
 */
export function RemovalStatusLine({
  removal,
  place,
  canRetry,
  onRetried,
}: {
  removal: OutreachRemovalView | null;
  place: "JustCall" | "Instantly" | "Sales Dialer";
  canRetry: boolean;
  onRetried?: () => void;
}) {
  if (place === "Sales Dialer") return <DialerRemovalLine removal={removal} canRetry={canRetry} onRetried={onRetried} />;
  if (!removal) return null;
  if (removal.status === "queued") {
    return (
      <span className="text-sm font-semibold text-copy" data-removal-state="queued" data-removal-target={removal.target} role="status">
        Being removed from {place}…
      </span>
    );
  }
  if (removal.status === "failed") {
    return (
      <span className="flex flex-col gap-2" data-removal-state="failed" data-removal-target={removal.target}>
        <span className="text-sm font-semibold wrap-break-word text-stop">
          Removal from {place} failed ({removal.error ?? "unknown error"}); remove it in {place} by hand.
        </span>
        {canRetry ? <RemovalRetryButton removal={removal} place={place} onRetried={onRetried} /> : null}
      </span>
    );
  }
  const when = removal.finishedAt ? ` on ${formatEasternMoment(removal.finishedAt)}` : "";
  const kept = place === "JustCall" && removal.keptFor.length > 0;
  const what = kept
    ? "Unlinked from JustCall"
    : place === "Instantly" && removal.campaigns.length
      ? `Removed from Instantly campaign ${removal.campaigns.map((c) => `“${c}”`).join(", ")}`
      : `Removed from ${place}`;
  return (
    <span className="text-sm wrap-break-word text-copy" data-removal-state="done" data-removal-target={removal.target} data-removal-kept={kept ? "" : undefined}>
      {what}
      {when}: {removalReasonText(removal.reason)}.
      {kept ? ` The JustCall contact was kept, because ${sharedWithText(removal.keptFor)} uses it too.` : null}
    </span>
  );
}

/**
 * Unit 2.16: the Sales Dialer campaigns' removal line under the JustCall row:
 * "Being removed from its Sales Dialer campaigns…", the failure (red, Retry
 * for admins), or "Removed from Sales Dialer campaign “X” on …: marked do not call."
 */
function DialerRemovalLine({
  removal,
  canRetry,
  onRetried,
}: {
  removal: OutreachRemovalView | null;
  canRetry: boolean;
  onRetried?: () => void;
}) {
  if (!removal) return null;
  if (removal.status === "queued") {
    return (
      <span className="text-sm font-semibold text-copy" data-removal-state="queued" data-removal-target="sales_dialer" role="status">
        Being removed from its Sales Dialer campaigns…
      </span>
    );
  }
  if (removal.status === "failed") {
    return (
      <span className="flex flex-col gap-2" data-removal-state="failed" data-removal-target="sales_dialer">
        <span className="text-sm font-semibold wrap-break-word text-stop">
          Removal from the Sales Dialer campaigns failed ({removal.error ?? "unknown error"}); remove it from the campaigns in
          JustCall&apos;s Sales Dialer by hand.
        </span>
        {canRetry ? <RemovalRetryButton removal={removal} place="the Sales Dialer campaigns" onRetried={onRetried} /> : null}
      </span>
    );
  }
  const when = removal.finishedAt ? ` on ${formatEasternMoment(removal.finishedAt)}` : "";
  const what = removal.campaigns.length
    ? `Removed from Sales Dialer campaign ${removal.campaigns.map((c) => `“${c}”`).join(", ")}`
    : "Removed from its Sales Dialer campaigns";
  return (
    <span className="text-sm wrap-break-word text-copy" data-removal-state="done" data-removal-target="sales_dialer">
      {what}
      {when}: {removalReasonText(removal.reason)}.
      {removal.keptFor.length
        ? ` The number was left in the campaign, because ${sharedWithText(removal.keptFor)} has the same number there.`
        : null}
    </span>
  );
}
