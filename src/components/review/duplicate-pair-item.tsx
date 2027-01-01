"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { DUPLICATE_SIGNAL_LABELS, newSignals, type DuplicateSignal } from "@/lib/duplicates";
import type { DuplicatePairView, DuplicateSideView, ReviewItemView } from "@/lib/import-types";
import { formatEasternMoment } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";

const button =
  "min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

/** "Sehar Ali saved it", "N8N (Prospect research) filled it in". */
function sourceLine(item: ReviewItemView): string {
  const d = item.details;
  const who = typeof d.savedByName === "string" && d.savedByName ? d.savedByName : null;
  const verb = d.savedVia === "n8n" ? "filled it in" : "saved it";
  return `${who ? `Found when ${who} ${verb}` : "Found on a save"}, ${formatEasternMoment(item.createdAt)}`;
}

function sideName(side: DuplicateSideView): string {
  return side.visible && side.name ? side.name : "an organization assigned to another rep";
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * A possible-duplicate pair on Review or on either organization's record
 * (unit 3.4a; done rules duplicates.md 2, 3, 5): every signal that matched,
 * both organizations side by side with their key fields (read now, so edits
 * since show), "Open" for each, and "Not a duplicate". For a rep, another
 * rep's organization is a blank panel: the server sends nothing of it.
 *
 * Nothing here changes either record. Unit 3.4b: "Merge" (admins only, with
 * both organizations in view) next to "Not a duplicate" opens the merge view
 * (`onMerge`, on Review); on a record, where there is no merge view, admins
 * get a link to Review instead. The server refuses anyone else.
 */
export function DuplicatePairItem({
  item,
  pair,
  busy,
  onDismiss,
  onMerge,
  onRecord = false,
}: {
  item: ReviewItemView;
  pair: DuplicatePairView;
  busy: boolean;
  onDismiss: () => void;
  /** Unit 3.4b: opens the merge view (Review only). */
  onMerge?: () => void;
  /** On an organization's record: titled by the reason, as the record's other items are. */
  onRecord?: boolean;
}) {
  const [a, b] = pair.organizations;
  const title = onRecord ? "Possible duplicate organization" : `${a.visible && a.name ? a.name : "An organization"} and ${sideName(b)}`;
  const again = pair.dismissedSignals.length ? newSignals(pair.signals, pair.dismissedSignals) : [];
  return (
    <li data-review-item={item.id} data-duplicate-pair className="flex flex-col gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="font-semibold break-words">{title}</p>
        <ul aria-label="Why they look the same" className="mt-1.5 flex flex-wrap gap-1.5">
          {pair.signals.map((s) => (
            <li
              key={s}
              data-signal={s}
              className={`rounded-chip border px-2 py-0.5 text-xs font-semibold ${
                s === "name_city" || s === "ein" ? "border-carbon text-carbon" : "border-ruling text-copy"
              }`}
            >
              {DUPLICATE_SIGNAL_LABELS[s]}
              {again.includes(s) ? " (new)" : ""}
            </li>
          ))}
        </ul>
        {pair.dismissedSignals.length ? (
          <p data-dismissed-before className="mt-1.5 text-[0.9375rem] break-words">
            Marked not a duplicate before, with {listSignals(pair.dismissedSignals)}. Raised again for {listSignals(again)}.
          </p>
        ) : null}
        <p className="mt-1 text-xs text-copy">{sourceLine(item)}. Nothing was merged or changed.</p>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        <SidePanel side={a} label="Saved" />
        <SidePanel side={b} label="Matched" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {pair.canDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            disabled={busy}
            aria-label={`Not a duplicate: ${title}`}
            className={button}
          >
            Not a duplicate
          </button>
        ) : (
          <span className="text-xs text-copy">An admin, or the assigned rep when they can see both, decides this</span>
        )}
        {/* Unit 3.4b (rules 4 and 5): Merge, admins only; the admin picks the survivor in the merge view. */}
        {pair.canMerge && onMerge ? (
          <button type="button" onClick={onMerge} disabled={busy} aria-label={`Merge: ${title}`} className={button} data-merge-open>
            Merge
          </button>
        ) : pair.canMerge ? (
          <Link href="/review" className={`${button} inline-flex items-center`}>
            Merge on Review
          </Link>
        ) : null}
      </div>
    </li>
  );
}

function listSignals(signals: DuplicateSignal[]): string {
  const words = signals.map((s) => lowerFirst(DUPLICATE_SIGNAL_LABELS[s]).replace(" (stronger match)", ""));
  if (words.length <= 1) return words[0] ?? "no signal";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function SidePanel({ side, label }: { side: DuplicateSideView; label: string }) {
  if (!side.visible) {
    return (
      <div data-duplicate-side="hidden" className="min-w-0 rounded-panel border border-dashed border-ruling px-3 py-2">
        <p className="text-2xs font-semibold tracking-wide text-copy uppercase">{label}</p>
        <p className="mt-0.5 text-[0.9375rem] break-words">An organization assigned to another rep</p>
        <p className="mt-0.5 text-xs text-copy">An admin can see and open it.</p>
      </div>
    );
  }
  const rows: [string, ReactNode][] = [
    ["City / state", side.place ?? "Not known"],
    ["Domain", side.domain ?? "None"],
    ["Working email", side.workingEmail ?? "None"],
    ["Rep", side.assignedRepName ?? "Unassigned"],
    [
      "Status",
      side.status ? (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusTag status={side.status} />
          {side.doNotCall ? <DoNotCallMark /> : null}
        </span>
      ) : (
        "No lead"
      ),
    ],
    ["Leads", String(side.leadCount ?? 0)],
  ];
  return (
    <div data-duplicate-side={side.organizationId ?? undefined} className="min-w-0 rounded-panel border border-ruling px-3 py-2">
      <p className="text-2xs font-semibold tracking-wide text-copy uppercase">{label}</p>
      <div className="mt-0.5 flex min-w-0 items-start justify-between gap-2">
        <p className="min-w-0 font-semibold break-words">{side.name}</p>
        <Link
          href={`/organizations/${side.organizationId}`}
          aria-label={`Open ${side.name}`}
          className="inline-flex min-h-10 shrink-0 items-center rounded-chip px-2 text-sm font-semibold underline-offset-2 hover:underline"
        >
          Open
        </Link>
      </div>
      <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-copy">{term}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
