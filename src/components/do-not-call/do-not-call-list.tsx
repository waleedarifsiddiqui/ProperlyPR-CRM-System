"use client";

import Link from "next/link";
import { startTransition, useId, useOptimistic, useState } from "react";
import { clearDoNotCallAction } from "@/app/actions/do-not-call";
import type { DoNotCallItem, DoNotCallPage } from "@/lib/record-sections";
import { formatPhone } from "@/lib/phone";
import { statusLabel } from "@/lib/statuses";
import { formatEasternMoment } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * The Do Not Call list (unit 1.7). Every lead flagged do-not-call that the
 * person may see, with when, by whom and why it was marked. Contact details
 * are plain text: there is no tel: or mailto: link anywhere on this page
 * (done rules 2 and 5).
 *
 * Admins get "Clear do not call" with a confirmation that states what it
 * means legally and asks for a reason (required). Reps never see it, and the
 * server refuses them anyway.
 */
export function DoNotCallList({ page }: { page: DoNotCallPage }) {
  const [cleared, markCleared] = useOptimistic<Set<string>, string>(new Set(), (current, id) => new Set([...current, id]));
  // A refused clear: the row is hidden while the server answers, so it comes
  // back as a new row; this keeps its form open with the message and the reason.
  const [failures, setFailures] = useState<Record<string, Failure>>({});
  function onFailed(leadId: string, failure: Failure | null) {
    setFailures((current) => {
      const next = { ...current };
      if (failure) next[leadId] = failure;
      else delete next[leadId];
      return next;
    });
  }
  const items = page.items.filter((i) => !cleared.has(i.leadId));
  const left = page.total - (page.items.length - items.length);

  if (left <= 0) {
    return (
      <div className="mt-6 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
        <p className="text-base font-semibold">No do-not-call leads</p>
        <p className="mt-1 text-sm text-copy">
          A lead lands here when someone marks it do not call, or an import says not to call it.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-6">
      <p className="text-sm text-copy" aria-live="polite">
        {left.toLocaleString("en-US")} {left === 1 ? "lead is" : "leads are"} do not call. The CRM won&apos;t call, text,
        email or export them.
        {page.total > page.items.length ? ` Showing the first ${page.items.length}, by organization name.` : ""}
      </p>
      <ul aria-label="Do not call" className="mt-3 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
        {items.map((item) => (
          <DoNotCallRow
            key={item.leadId}
            item={item}
            canClear={page.canClear}
            onCleared={markCleared}
            failure={failures[item.leadId] ?? null}
            onFailed={onFailed}
          />
        ))}
      </ul>
    </div>
  );
}

type Failure = { error: string; reason: string };

function DoNotCallRow({
  item,
  canClear,
  onCleared,
  failure,
  onFailed,
}: {
  item: DoNotCallItem;
  canClear: boolean;
  onCleared: (leadId: string) => void;
  failure: Failure | null;
  onFailed: (leadId: string, failure: Failure | null) => void;
}) {
  const { openLead } = useWorkspace();
  const [confirming, setConfirming] = useState(failure !== null);
  const marked = item.markedAt
    ? `Marked ${formatEasternMoment(item.markedAt)}${item.markedBy ? ` by ${item.markedBy}` : ""}.`
    : "When it was marked isn't recorded.";

  return (
    <li data-dnc-item={item.leadId} className="px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openLead(item.leadId)}
              className="text-left font-semibold break-words underline-offset-2 hover:underline"
            >
              {item.organizationName}
            </button>
            <DoNotCallMark />
          </p>
          <p className="mt-0.5 text-[0.9375rem] break-words">
            {item.personName ?? "No contact name"}
            {item.contactRole ? <span className="text-copy">, {item.contactRole}</span> : null}
          </p>
          {/* Plain text only: no tel: or mailto: (done rules 2 and 5). */}
          <dl className="mt-1 grid gap-x-4 gap-y-0.5 text-[0.9375rem] sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-copy">Phone</dt>
            <dd className="tabular-nums" data-contact="phone">
              {item.phone ? formatPhone(item.phone) : <span className="text-copy">None</span>}
            </dd>
            <dt className="text-copy">Email</dt>
            <dd className="break-all" data-contact="email">
              {item.workingEmail ?? item.publishedEmailCandidate ?? <span className="text-copy">None</span>}
            </dd>
          </dl>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <StatusTag status={item.status} />
            <span className="text-copy">{item.assignedRepName ? `Rep: ${item.assignedRepName}` : "Unassigned"}</span>
          </p>
          <p className="mt-1 text-sm text-copy">{marked}</p>
          {item.reason ? (
            <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed break-words whitespace-pre-line">
              {item.reason}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Link
            href={`/organizations/${item.organizationId}`}
            aria-label={`Full record of ${item.organizationName}`}
            className="inline-flex min-h-10 items-center rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
          >
            Full record
          </Link>
          {canClear && !confirming ? (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              aria-label={`Clear do not call: ${item.organizationName}`}
              className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            >
              Clear do not call
            </button>
          ) : null}
        </div>
      </div>
      {canClear && confirming ? (
        <ClearConfirm
          item={item}
          failure={failure}
          onCancel={() => {
            setConfirming(false);
            onFailed(item.leadId, null);
          }}
          onCleared={onCleared}
          onFailed={onFailed}
        />
      ) : null}
    </li>
  );
}

/**
 * The admin's confirmation: what clearing means (the lead can be called,
 * texted, emailed and exported again; contacting someone who asked not to be
 * contacted can bring fines under US telemarketing law), and a required
 * reason that goes on the lead's timeline.
 */
function ClearConfirm({
  item,
  failure,
  onCancel,
  onCleared,
  onFailed,
}: {
  item: DoNotCallItem;
  failure: Failure | null;
  onCancel: () => void;
  onCleared: (leadId: string) => void;
  onFailed: (leadId: string, failure: Failure | null) => void;
}) {
  const id = useId();
  const toast = useToast();
  const local = useLocalChanges();
  const [reason, setReason] = useState(failure?.reason ?? "");
  const [problem, setProblem] = useState<string | null>(failure?.error ?? null);
  const [busy, setBusy] = useState(false);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason.trim()) {
      setProblem("Write why the flag is being cleared. The reason is kept on the lead's timeline.");
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      onCleared(item.leadId);
      local.begin(item.leadId);
      const result = await clearDoNotCallAction(item.leadId, reason);
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        onFailed(item.leadId, { error: result.error, reason });
        toast({ message: result.error, tone: "error" });
        return;
      }
      onFailed(item.leadId, null);
      local.apply(result.data);
      toast({
        message: `Cleared do not call on ${item.organizationName}. Its status is ${statusLabel(result.data.status)}.`,
        tone: "done",
      });
    });
  }

  return (
    <form
      onSubmit={onSubmit}
      aria-labelledby={`${id}-title`}
      noValidate
      className="mt-3 rounded-panel border border-stop bg-sheet p-3"
    >
      <p id={`${id}-title`} className="font-bold break-words text-stop">
        Clear do not call on {item.organizationName}?
      </p>
      <p className="mt-1 text-sm leading-relaxed">
        This lead asked not to be contacted. Once cleared, the CRM will let anyone call, text, email or export it to
        JustCall again. Contacting someone who asked not to be contacted can bring fines under US telemarketing law, so
        only clear it if they have clearly asked to hear from us again, or it was marked by mistake.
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
        placeholder="e.g. Marked by mistake; they asked for a call back on Dec 18"
        className="mt-1 block w-full rounded-chip border border-ruling bg-sheet px-3 py-2 text-base placeholder:text-copy"
      />
      <p className="mt-1 text-xs text-copy">
        The lead goes back to the status it had before it was marked do not call (New if it had none), or keeps its
        status if that isn&apos;t Do not call; the reason goes on its timeline.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy}
          className="min-h-11 rounded-chip bg-stop px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {busy ? "Clearing" : "Clear do not call"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
