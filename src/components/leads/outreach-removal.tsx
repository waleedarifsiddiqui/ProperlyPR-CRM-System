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

/**
 * The page's server data (the removal's state) is read again when the CRM
 * records a removal on this lead, from this tab's change or anyone's.
 */
export function useRefreshOnRemoval(leadId: string) {
  const router = useRouter();
  useLeadChanges((event) => {
    if (event.lead.id === leadId && event.change.kind === "outreach_removed") router.refresh();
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
  place: "JustCall" | "Instantly";
  canRetry: boolean;
  onRetried?: () => void;
}) {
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
