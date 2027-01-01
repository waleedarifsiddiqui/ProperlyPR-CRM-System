"use client";

import Link from "next/link";
import { startTransition, useEffect, useId, useRef, useState } from "react";
import { mergeDuplicatePairAction, mergePreviewAction } from "@/app/actions/merge";
import { useLeadActions } from "@/components/leads/use-lead-actions";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";
import { TagChipList } from "@/components/tags/tag-chip";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { OverlayTour } from "@/components/tours/overlay-tour";
import {
  describeMergeFields,
  fieldsToFill,
  isBlankMergeValue,
  MERGE_FIELD_LABELS,
  MERGE_FIELDS,
  type MergeField,
  type MergePreview,
  type MergeResult,
  type MergeSideView,
  type MergeValue,
} from "@/lib/merge";
import { isLeadSource, LEAD_SOURCE_LABELS } from "@/lib/lead-source";
import { formatUsd } from "@/lib/deal";
import { formatPhone } from "@/lib/phone";
import { formatLongDate } from "@/lib/time";
import { PIPELINE_ORDER, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";

type Phase =
  | { kind: "loading" }
  | { kind: "failed"; error: string }
  | { kind: "choose"; preview: MergePreview }
  | { kind: "done"; result: MergeResult };

/**
 * The merge view (unit 3.4b; done rules duplicates.md 4 and 5), opened by an
 * admin's "Merge" on a possible-duplicate pair on Review. It reads both
 * organizations now (`getMergePreview`, admins only), shows them side by side
 * (stacked on a phone) with the fields that differ marked, and the admin
 * picks which one to keep. Before merging it says what the survivor gets:
 * the blank fields filled from the other, the rows that move, do not call or
 * do not email carried over, and the other going to Trash. The server does
 * the merge again from what is stored then (`mergeDuplicatePair`).
 *
 * The result screen lists what was filled and moved; when the survivor is New
 * and the other was further along, it says so and offers a status box to
 * change the survivor's status (nothing changes unless the admin does).
 * Nothing here merges on its own (rule 5).
 */
export function MergeDialog({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const titleId = useId();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [survivorId, setSurvivorId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Unit 3.35e: the dialog's element, for its first-run tour (which looks for its parts only inside it).
  const [dialogElement, setDialogElement] = useState<HTMLElement | null>(null);

  useEffect(() => {
    let live = true;
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof mergePreviewAction>>;
      try {
        result = await mergePreviewAction(itemId);
      } catch {
        result = { ok: false, error: "The two records couldn't be loaded. Check your connection and try again." };
      }
      if (!live) return;
      setPhase(result.ok ? { kind: "choose", preview: result.data } : { kind: "failed", error: result.error });
    });
    closeRef.current?.focus();
    return () => {
      live = false;
    };
  }, [itemId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const merge = () => {
    if (!survivorId || busy) return;
    setBusy(true);
    setProblem(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof mergeDuplicatePairAction>>;
      try {
        result = await mergeDuplicatePairAction(itemId, survivorId);
      } catch {
        result = { ok: false, error: "Nothing was merged. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setPhase({ kind: "done", result: result.data });
    });
  };

  return (
    <>
      <div className="fixed inset-0 z-[45] flex items-stretch justify-center bg-carbon/40 sm:items-center sm:p-4" data-merge-backdrop>
        <section
          ref={setDialogElement}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-merge-dialog={phase.kind}
          className="flex max-h-dvh w-full min-w-0 animate-rise flex-col bg-sheet text-carbon sm:max-h-[90dvh] sm:max-w-4xl sm:rounded-panel sm:border sm:border-ruling sm:shadow-[0_16px_40px_rgb(18_21_49/0.3)]"
        >
          <header className="flex items-center gap-2 border-b border-ruling py-2 pt-[max(0.5rem,env(safe-area-inset-top))] pr-2 pl-4">
            <h2 id={titleId} className="min-w-0 flex-1 text-lg font-bold break-words">
              {phase.kind === "done" ? "Merged" : "Merge two organizations"}
            </h2>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-chip hover:bg-wash disabled:opacity-40"
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            {phase.kind === "loading" ? <p className="text-sm text-copy">Loading both records…</p> : null}
            {phase.kind === "failed" ? (
              <p role="alert" className="text-[0.9375rem] font-semibold text-stop">
                {phase.error}
              </p>
            ) : null}
            {phase.kind === "choose" ? (
              <Choose preview={phase.preview} survivorId={survivorId} onPick={setSurvivorId} />
            ) : null}
            {phase.kind === "done" ? <Done result={phase.result} onClose={onClose} /> : null}
          </div>
          {phase.kind === "choose" ? (
            <footer className="flex flex-col gap-2 border-t border-ruling px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-end">
              {problem ? (
                <p role="alert" className="text-sm font-semibold text-stop sm:mr-auto">
                  {problem}
                </p>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={merge}
                disabled={!survivorId || busy}
                data-merge-confirm
                data-tour="merge-confirm"
                className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-50"
              >
                {busy
                  ? "Merging…"
                  : survivorId
                    ? `Merge into ${phase.preview.sides.find((s) => s.organizationId === survivorId)?.name ?? "the one kept"}`
                    : "Pick the one to keep"}
              </button>
            </footer>
          ) : null}
        </section>
      </div>
      {/* Unit 3.35e (first-run-tours.md rule 12): the dialog's first-run tour, once both records have loaded. Beside
          the dialog, not in it; Esc in the tour's card closes only the tour. */}
      <OverlayTour screen="merge-duplicates" open ready={phase.kind === "choose"} overlay={dialogElement} />
    </>
  );
}

function shownValue(field: MergeField, value: MergeValue, side: MergeSideView): string {
  // Unit 4.3b: the source by its name ("Unknown" is its blank, filled from the other side).
  if (field === "source") return isLeadSource(value) ? LEAD_SOURCE_LABELS[value] : "Unknown";
  if (isBlankMergeValue(field, value)) return "Empty";
  if (field === "assignedRepId") return side.repName ?? "A rep";
  if (field === "phone" && typeof value === "string") return formatPhone(value);
  if (field === "emailAllowed") return value === "yes" ? "Yes" : value === "no" ? "No" : "Not known yet";
  if (field === "reportedRevenueUsd" && typeof value === "number") return `$${value.toLocaleString("en-US")}`;
  if (field === "justcallContactId") return "Linked";
  // Unit 4.1's deal: cents as dollars, the close date as a calendar date (no time, so no zone).
  if (field === "dealValueCents" && typeof value === "number") return formatUsd(value);
  if (field === "expectedCloseDate" && typeof value === "string") return formatLongDate(value);
  return String(value);
}

function sameValue(field: MergeField, a: MergeValue, b: MergeValue): boolean {
  if (isBlankMergeValue(field, a) && isBlankMergeValue(field, b)) return true;
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

function Choose({ preview, survivorId, onPick }: { preview: MergePreview; survivorId: string | null; onPick: (id: string) => void }) {
  const [a, b] = preview.sides;
  const survivor = survivorId === a.organizationId ? a : survivorId === b.organizationId ? b : null;
  const other = survivor ? (survivor === a ? b : a) : null;
  const filled = survivor && other ? fieldsToFill(survivor.values, other.values, { hasLead: Boolean(survivor.leadId && other.leadId) }) : [];
  const differs = MERGE_FIELDS.filter((f) => !sameValue(f, a.values[f], b.values[f]));
  const group = useId();

  return (
    <div className="space-y-4">
      <p className="text-[0.9375rem] leading-relaxed" data-tour="merge-intro">
        Pick the one to keep. Its filled fields stay as they are; its empty fields are filled from the other. Everything on the
        other (calls, emails, tasks, follow-up, notes, review items, JustCall and Instantly links, tags) moves to it, and the other
        goes to Trash. {differs.length ? `${differs.length} ${differs.length === 1 ? "field differs" : "fields differ"}, marked below.` : "No field differs."}
      </p>
      <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0 md:grid-cols-2" data-tour="merge-sides">
        <legend className="sr-only">Which organization to keep</legend>
        {[a, b].map((side) => (
          <SideCard
            key={side.organizationId}
            side={side}
            other={side === a ? b : a}
            group={group}
            picked={survivorId === side.organizationId}
            filling={survivorId === side.organizationId ? filled : []}
            differs={differs}
            onPick={() => onPick(side.organizationId)}
          />
        ))}
      </fieldset>
      {survivor && other ? <Summary survivor={survivor} other={other} filled={filled} /> : null}
    </div>
  );
}

function SideCard({
  side,
  other,
  group,
  picked,
  filling,
  differs,
  onPick,
}: {
  side: MergeSideView;
  other: MergeSideView;
  group: string;
  picked: boolean;
  filling: MergeField[];
  differs: MergeField[];
  onPick: () => void;
}) {
  return (
    <div
      data-merge-side={side.organizationId}
      className={`min-w-0 rounded-panel border px-3 py-3 ${picked ? "border-carbon ring-1 ring-carbon" : "border-ruling"}`}
    >
      <label className="flex min-h-11 cursor-pointer items-start gap-3">
        <input type="radio" name={group} checked={picked} onChange={onPick} className="mt-1 size-4 shrink-0 accent-carbon" />
        <span className="min-w-0">
          <span className="block font-semibold break-words">{side.name}</span>
          <span className="block text-sm text-copy">{picked ? "Keep this one" : "Keep this one instead"}</span>
        </span>
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-sm">
        {side.status ? <StatusTag status={side.status} /> : <span className="text-copy">No lead</span>}
        {side.doNotCall ? <DoNotCallMark /> : null}
        {side.doNotEmail ? <span className="rounded-chip border border-stop px-1.5 text-xs font-semibold text-stop">Do not email</span> : null}
        {side.paused ? <span className="rounded-chip border border-ruling px-1.5 text-xs font-semibold">Outreach paused</span> : null}
      </div>
      <TagChipList tags={side.tags} className="mt-2" />
      <dl className="mt-2 divide-y divide-ruling border-y border-ruling text-sm">
        {MERGE_FIELDS.map((f) => {
          const fill = filling.includes(f);
          const differ = differs.includes(f);
          return (
            <div
              key={f}
              data-merge-field={f}
              data-differs={differ ? "" : undefined}
              data-fills={fill ? "" : undefined}
              className={`grid grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)] gap-2 py-1.5 ${differ ? "bg-pad" : ""}`}
            >
              <dt className="pl-1 text-copy">{MERGE_FIELD_LABELS[f]}</dt>
              <dd className="min-w-0 pr-1 [overflow-wrap:anywhere]">
                {fill ? (
                  <>
                    <span className="font-semibold">{shownValue(f, other.values[f], other)}</span>
                    <span className="block text-xs text-copy">Filled from {other.name}</span>
                  </>
                ) : (
                  <span className={isBlankMergeValue(f, side.values[f]) ? "text-copy" : differ ? "font-semibold" : ""}>
                    {shownValue(f, side.values[f], side)}
                  </span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="mt-2 text-xs text-copy">
        {side.counts.leads} {side.counts.leads === 1 ? "lead" : "leads"}, {side.counts.calls} {side.counts.calls === 1 ? "call" : "calls"},{" "}
        {side.counts.emails} {side.counts.emails === 1 ? "email" : "emails"}, {side.counts.tasks} {side.counts.tasks === 1 ? "task" : "tasks"},{" "}
        {side.counts.timeline} timeline {side.counts.timeline === 1 ? "entry" : "entries"}
      </p>
    </div>
  );
}

function Summary({ survivor, other, filled }: { survivor: MergeSideView; other: MergeSideView; filled: MergeField[] }) {
  const lines: string[] = [];
  lines.push(filled.length ? `Filled from ${other.name}: ${describeMergeFields(filled)}.` : `No field is filled: ${survivor.name} has everything ${other.name} has.`);
  if (survivor.leadId || !other.leadId) {
    const c = other.counts;
    lines.push(
      `Moves to ${survivor.name}: ${c.calls} ${c.calls === 1 ? "call" : "calls"}, ${c.emails} ${c.emails === 1 ? "email" : "emails"}, ${c.tasks} ${c.tasks === 1 ? "task" : "tasks"}, ${c.timeline} timeline ${c.timeline === 1 ? "entry" : "entries"} and ${c.reviewItems} review ${c.reviewItems === 1 ? "item" : "items"}, with its meetings, Instantly messages, campaign entries, notifications, files, comments and tags.`,
    );
  } else {
    lines.push(`${survivor.name} has no lead, so it takes ${other.name}'s ${other.counts.leads === 1 ? "lead" : "leads"} as they are.`);
  }
  if (other.doNotCall && !survivor.doNotCall) lines.push(`${other.name} is do not call, so ${survivor.name} becomes do not call.`);
  if (other.doNotEmail && !survivor.doNotEmail) lines.push(`${other.name} is do not email, so ${survivor.name} becomes do not email.`);
  if (other.paused && !survivor.paused) lines.push(`${other.name}'s outreach is paused; the pause comes with its review item.`);
  if (survivor.status && other.status && survivor.status !== other.status) {
    lines.push(`${survivor.name} keeps its status, ${statusLabel(survivor.status)} (${other.name} is ${statusLabel(other.status)}).`);
  }
  lines.push(`${other.name} goes to Trash with “Merged into ${survivor.name}” on its timeline. Restoring it later doesn't move anything back.`);
  return (
    <div className="rounded-panel bg-pad px-3 py-3" data-merge-summary data-tour="merge-summary">
      <h3 className="text-sm font-semibold">What the merge does</h3>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-[0.9375rem] leading-relaxed">
        {lines.map((line) => (
          <li key={line} className="break-words">
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Done({ result, onClose }: { result: MergeResult; onClose: () => void }) {
  const { openLead } = useWorkspace();
  const m = result.moved;
  const d = result.dropped;
  const droppedLines = [
    d.instantlyCampaigns ? `${d.instantlyCampaigns} Instantly campaign ${d.instantlyCampaigns === 1 ? "entry" : "entries"} both had (kept ${result.survivorName}'s)` : null,
    d.dialerCampaigns ? `${d.dialerCampaigns} Sales Dialer ${d.dialerCampaigns === 1 ? "entry" : "entries"} both had (kept ${result.survivorName}'s)` : null,
    d.tracksStopped ? `${d.tracksStopped} follow-up ${d.tracksStopped === 1 ? "track" : "tracks"} stopped (${result.survivorName}'s own carries on)` : null,
  ].filter(Boolean);
  return (
    <div className="space-y-4" data-merge-result>
      <p className="text-[0.9375rem] leading-relaxed">
        Merged <span className="font-semibold">{result.otherName}</span> into <span className="font-semibold">{result.survivorName}</span>.{" "}
        {result.otherName} is in Trash.
      </p>
      <ul className="list-disc space-y-1 pl-5 text-[0.9375rem] leading-relaxed">
        <li>{result.filled.length ? `Filled from ${result.otherName}: ${describeMergeFields(result.filled)}.` : "No fields were filled."}</li>
        {m.leads ? (
          <li>
            {m.leads} {m.leads === 1 ? "lead moved" : "leads moved"} to {result.survivorName}.
          </li>
        ) : (
          <li>
            Moved: {m.calls} {m.calls === 1 ? "call" : "calls"}, {m.emails} {m.emails === 1 ? "email" : "emails"}, {m.tasks}{" "}
            {m.tasks === 1 ? "task" : "tasks"}, {m.timeline} timeline {m.timeline === 1 ? "entry" : "entries"}, {m.reviewItems} review{" "}
            {m.reviewItems === 1 ? "item" : "items"}.
          </li>
        )}
        {droppedLines.length ? <li>Not copied, because {result.survivorName} already had them: {droppedLines.join("; ")}.</li> : null}
        {result.madeDoNotCall ? <li>{result.survivorName} is now do not call.</li> : null}
        {result.madeDoNotEmail ? <li>{result.survivorName} is now do not email.</li> : null}
      </ul>
      {result.offerStatusChange && result.survivorLeadId && result.otherStatus ? (
        <StatusOffer result={result} />
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {result.survivorLeadId ? (
          <button
            type="button"
            onClick={() => {
              openLead(result.survivorLeadId!);
              onClose();
            }}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
          >
            Open {result.survivorName}
          </button>
        ) : (
          <Link
            href={`/organizations/${result.survivorOrganizationId}`}
            className="inline-flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
          >
            Open {result.survivorName}
          </Link>
        )}
        <button
          type="button"
          onClick={onClose}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy"
        >
          Done
        </button>
      </div>
    </div>
  );
}

/** Rule 4: the survivor is New and the other was further along; the admin may change the status now. */
function StatusOffer({ result }: { result: MergeResult }) {
  const id = useId();
  const { changeStatus } = useLeadActions();
  const options: LeadStatus[] = PIPELINE_ORDER.filter((s) => s !== "do_not_call");
  // Starts at the other record's status (always one of the options: `offersStatusChange` leaves Do not call out).
  const [to, setTo] = useState<LeadStatus>(options.includes(result.otherStatus!) ? result.otherStatus! : options[0]);
  const [current, setCurrent] = useState<LeadStatus>(result.survivorStatus ?? "new");
  const [busy, setBusy] = useState(false);

  const apply = () => {
    if (busy || to === current) return;
    setBusy(true);
    startTransition(async () => {
      const saved = await changeStatus({ id: result.survivorLeadId!, organizationName: result.survivorName, status: current }, to);
      setBusy(false);
      if (saved) setCurrent(saved.status);
    });
  };

  return (
    <div className="rounded-panel border border-ruling px-3 py-3" data-merge-status-offer>
      <p className="flex flex-wrap items-center gap-1.5 text-[0.9375rem]">
        {current === (result.survivorStatus ?? "new") ? `${result.survivorName} kept its status,` : `${result.survivorName} is now`}{" "}
        <StatusTag status={current} />. {result.otherName} was <StatusTag status={result.otherStatus!} />.
      </p>
      {current === "new" ? (
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
          <label htmlFor={`${id}-status`} className="min-w-0 text-sm font-semibold">
            Change {result.survivorName}&apos;s status
            <select
              id={`${id}-status`}
              value={to}
              onChange={(event) => setTo(event.target.value as LeadStatus)}
              className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base font-normal sm:w-64"
            >
              {options.map((s) => (
                <option key={s} value={s}>
                  {statusLabel(s)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={apply}
            disabled={busy || to === current}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-50"
          >
            {busy ? "Saving" : "Change status"}
          </button>
        </div>
      ) : (
        <p className="mt-1 text-sm text-copy">Status changed.</p>
      )}
      <p className="mt-2 text-xs text-copy">Leave it as New if that is right; nothing changes unless you change it here or on the record.</p>
    </div>
  );
}
