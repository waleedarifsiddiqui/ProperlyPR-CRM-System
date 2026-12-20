"use client";

import { startTransition, useId, useState } from "react";
import { clearDoNotEmailAction } from "@/app/actions/instantly";
import type { LeadSummary } from "@/lib/lead-types";
import { formatEasternMoment } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * The "Do not email" row's value (unit 2.7, done rule instantly.md 4): "No",
 * or "Do not email · unsubscribed on Dec 20, 2026, 3:04 PM" when Instantly
 * marked the lead (an unsubscribe or a "stop" reply). The record shows no
 * email link for such a lead and the server refuses any email to it
 * (`assertEmailAllowed`). Admins get "Clear do not email", with a required
 * reason that goes on the timeline; the server checks the role again.
 */

type DneLead = Pick<LeadSummary, "id" | "organizationName" | "doNotEmail" | "doNotEmailReason" | "doNotEmailAt">;

export function doNotEmailText(lead: DneLead): string | null {
  if (!lead.doNotEmail) return null;
  const why = lead.doNotEmailReason ?? "marked";
  return `Do not email · ${why}${lead.doNotEmailAt ? ` on ${formatEasternMoment(lead.doNotEmailAt)}` : ""}`;
}

export function DoNotEmailValue({
  lead,
  canClear,
  onCleared,
}: {
  lead: DneLead;
  canClear: boolean;
  onCleared?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const text = doNotEmailText(lead);
  if (!text) return <span data-do-not-email="no">No</span>;
  return (
    <span className="block">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span data-do-not-email="yes" className="font-semibold wrap-break-word text-stop">
          {text}
        </span>
        {canClear && !confirming ? (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Clear do not email
          </button>
        ) : null}
      </span>
      {canClear && confirming ? (
        <ClearConfirm
          lead={lead}
          onCancel={() => setConfirming(false)}
          onDone={() => {
            setConfirming(false);
            onCleared?.();
          }}
        />
      ) : null}
    </span>
  );
}

function ClearConfirm({ lead, onCancel, onDone }: { lead: DneLead; onCancel: () => void; onDone: () => void }) {
  const id = useId();
  const toast = useToast();
  const local = useLocalChanges();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason.trim()) {
      setProblem("Write why the mark is being cleared. The reason is kept on the lead's timeline.");
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      local.begin(lead.id);
      const result = await clearDoNotEmailAction(lead.id, reason);
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        toast({ message: result.error, tone: "error" });
        return;
      }
      local.apply(result.data);
      toast({ message: `Cleared do not email on ${lead.organizationName}.`, tone: "done" });
      onDone();
    });
  }

  return (
    <form onSubmit={onSubmit} aria-labelledby={`${id}-title`} noValidate className="mt-3 rounded-panel border border-stop bg-sheet p-3">
      <p id={`${id}-title`} className="font-bold wrap-break-word text-stop">
        Clear do not email on {lead.organizationName}?
      </p>
      <p className="mt-1 text-sm leading-relaxed">
        They unsubscribed or asked to stop. Once cleared, the CRM lets anyone email them or add them to a campaign
        again. Only clear it if they have clearly asked to hear from us again, or it was marked by mistake.
      </p>
      {problem ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <label htmlFor={`${id}-reason`} className="mt-3 block text-sm font-semibold">
        Reason (required)
      </label>
      <textarea
        id={`${id}-reason`}
        rows={2}
        maxLength={2000}
        required
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder="e.g. They emailed on Dec 20 asking to be sent the brochure"
        className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
      />
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy}
          className="min-h-10 rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-stop-wash disabled:opacity-50"
        >
          {busy ? "Clearing…" : "Clear do not email"}
        </button>
      </div>
    </form>
  );
}
