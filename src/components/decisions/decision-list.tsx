"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { startTransition, useEffect, useId, useMemo, useRef, useState, useTransition } from "react";
import { closeDecisionAction, recoverStepAction, scheduleDecisionAction } from "@/app/actions/decision-list";
import { assignRepAction } from "@/app/actions/leads";
import {
  ATTEMPT_SOURCE_LABELS,
  CLOSE_STATUS_HINTS,
  CLOSE_STATUSES,
  DECISION_REASON_DETAILS,
  DECISION_REASON_LABELS,
  DECISION_REASONS,
  decisionQueryToParams,
  DECISIONS_PATH,
  nextAfter,
  OUTCOME_UNKNOWN,
  SCHEDULE_CHANNEL_LABELS,
  type CloseStatus,
  type DecisionListPage,
  type DecisionQuery,
  type DecisionReason,
  type DecisionRow,
  type ScheduleChannel,
} from "@/lib/decision-list";
import { leadQueryToParams, EMPTY_QUERY } from "@/lib/lead-query";
import { formatPhone } from "@/lib/phone";
import { statusLabel } from "@/lib/statuses";
import { defaultDueValue, formatEastern, parseEasternInput } from "@/lib/tasks";
import { formatLongDate } from "@/lib/time";
import { AgreedPreview } from "@/components/time/agreed-preview";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2, points 1-6): the
 * working list of leads needing a decision (`/organizations/decisions`).
 *
 * Each row shows the reason in full, the owner, the last attempt (when, its
 * outcome or "Outcome unknown", where it is recorded) apart from when the
 * owner got the lead, earlier promises and restrictions, and the actions
 * that fit its reason: Schedule follow-up (channel, a US Eastern day and
 * time, the lead's own time, a preview of exactly what will be made), Close
 * with reason (the existing outcome rules), Assign (where allowed), Recover
 * step (an overdue stored step, with its original deadline), Open review
 * item, and Review history (the lead's timeline in the slide-over).
 *
 * "Save and next" moves on once, in the list's original order, after a
 * successful save; a failed save keeps the draft and the row where they are
 * and says why (what the lead owes now, whose it is). Cancel writes nothing.
 * Every save carries the draft's request key, so a retry or a double click is
 * saved once.
 */

const PRIMARY = "min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60";
const SECONDARY =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const CONTROL = "mt-1 block w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base min-h-11";

type Mode = "schedule" | "close" | "assign";

interface ScheduleDraft {
  mode: "schedule";
  channel: ScheduleChannel;
  date: string;
  time: string;
  note: string;
  requestKey: string;
}

interface CloseDraft {
  mode: "close";
  status: CloseStatus;
  reason: string;
  requestKey: string;
}

interface AssignDraft {
  mode: "assign";
  repId: string;
  requestKey: string;
}

type Draft = ScheduleDraft | CloseDraft | AssignDraft;

function newKey(): string {
  return crypto.randomUUID();
}

function startDraft(mode: Mode, row: DecisionRow, now: Date): Draft {
  if (mode === "schedule") {
    const [date, time] = defaultDueValue(now).split("T");
    return { mode, channel: row.callable ? "call" : "email", date, time, note: "", requestKey: newKey() };
  }
  if (mode === "close") return { mode, status: "closed_for_now", reason: "", requestKey: newKey() };
  return { mode, repId: "", requestKey: newKey() };
}

export function DecisionList({ page, query }: { page: DecisionListPage; query: DecisionQuery }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const toast = useToast();
  const [navigating, startNavigation] = useTransition();
  const now = useMemo(() => new Date(page.now), [page.now]);

  // Rows resolved here: hidden at once, until the server's next page arrives (the save's refresh).
  const [resolved, setResolved] = useState<{ page: DecisionListPage; ids: ReadonlySet<string> }>(() => ({ page, ids: new Set() }));
  const gone = useMemo(() => (resolved.page === page ? resolved.ids : new Set<string>()), [resolved, page]);
  const order = useMemo(() => page.rows.map((r) => r.leadId), [page.rows]);
  const rows = page.rows.filter((r) => !gone.has(r.leadId));

  // One open form at a time, with its draft kept across a failed save (and across the refresh).
  // The open form keeps a copy of its row (and where it was), so a refresh that drops the lead (someone else
  // decided meanwhile, heard live) doesn't take the rep's draft with it: the row stays until saved or cancelled.
  const [chosen, setChosen] = useState<{ leadId: string; draft: Draft; row?: DecisionRow; index?: number } | null>(null);
  // Save and next on a page's last row: the next lead is the next page's first, which the refresh brings onto
  // this page; its form opens when it arrives.
  const [pendingNext, setPendingNext] = useState<{ leadId: string; draft: Draft } | null>(null);
  const pendingRow = pendingNext ? rows.find((r) => r.leadId === pendingNext.leadId) : undefined;
  const active =
    chosen ??
    (pendingNext && pendingRow
      ? {
          leadId: pendingNext.leadId,
          draft: pendingNext.draft.mode === "schedule" && !pendingRow.callable ? { ...pendingNext.draft, channel: "email" as const } : pendingNext.draft,
        }
      : null);
  const setActive = (next: { leadId: string; draft: Draft } | null) => {
    setPendingNext(null);
    if (!next) {
      setChosen(null);
      return;
    }
    const kept = chosen?.leadId === next.leadId ? chosen : null;
    const row = page.rows.find((r) => r.leadId === next.leadId) ?? kept?.row;
    const index = rows.findIndex((r) => r.leadId === next.leadId);
    setChosen({ ...next, row, index: index >= 0 ? index : (kept?.index ?? 0) });
  };
  const held =
    chosen?.row && !gone.has(chosen.leadId) && !rows.some((r) => r.leadId === chosen.leadId) ? { row: chosen.row, index: chosen.index ?? 0 } : null;
  const shownRows = held ? [...rows.slice(0, held.index), held.row, ...rows.slice(held.index)] : rows;
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const focusTarget = useRef<string | null>(null);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    const el =
      target === "none"
        ? document.getElementById("decision-list-title")
        : list.current?.querySelector<HTMLElement>(`[data-decision-row="${CSS.escape(target)}"] [data-decision-focus]`);
    if (!el) return;
    focusTarget.current = null;
    el.focus();
    el.scrollIntoView({ block: "nearest" });
  });

  const go = (next: Partial<DecisionQuery>) => {
    const params = decisionQueryToParams({ ...query, page: 1, ...next });
    const lead = search.get("lead");
    if (lead) params.set("lead", lead);
    const qs = params.toString();
    startNavigation(() => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false }));
  };

  const open = (row: DecisionRow, mode: Mode) => {
    setErrors((e) => ({ ...e, [row.leadId]: "" }));
    setActive({ leadId: row.leadId, draft: startDraft(mode, row, now) });
  };
  const cancel = (row: DecisionRow) => {
    // Cancel writes nothing: the draft is dropped, the row stays.
    setActive(null);
    setErrors((e) => ({ ...e, [row.leadId]: "" }));
    focusTarget.current = row.leadId;
  };

  /** After a successful save: the row leaves; with "next", the next row in the original order opens the same action. */
  const advance = (row: DecisionRow, mode: Mode, andNext: boolean) => {
    const ids = new Set(gone).add(row.leadId);
    setResolved({ page, ids });
    const next = nextAfter(order, row.leadId, ids, page.nextPageFirstId);
    const nextRow = next ? page.rows.find((r) => r.leadId === next) ?? null : null;
    if (andNext && nextRow) {
      setActive({ leadId: nextRow.leadId, draft: startDraft(mode === "assign" ? "schedule" : mode, nextRow, now) });
    } else if (andNext && next) {
      setChosen(null);
      setPendingNext({ leadId: next, draft: startDraft(mode === "assign" ? "schedule" : mode, { ...page.rows[0], callable: true }, now) });
    } else {
      setActive(null);
    }
    focusTarget.current = next ?? "none";
  };

  const save = (row: DecisionRow, andNext: boolean) => {
    if (!active || active.leadId !== row.leadId || busy) return;
    const draft = active.draft;
    setBusy(row.leadId);
    setErrors((e) => ({ ...e, [row.leadId]: "" }));
    startTransition(async () => {
      let result: { ok: true; summary: string } | { ok: false; error: string };
      if (draft.mode === "schedule") {
        const r = await scheduleDecisionAction(row.leadId, {
          channel: draft.channel,
          due: `${draft.date}T${draft.time}`,
          note: draft.note,
          expectedReason: row.reason,
          requestKey: draft.requestKey,
        });
        result = r.ok ? { ok: true, summary: r.data.summary.split("\n")[0] } : r;
      } else if (draft.mode === "close") {
        const r = await closeDecisionAction(row.leadId, { status: draft.status, reason: draft.reason, expectedReason: row.reason, requestKey: draft.requestKey });
        result = r.ok ? { ok: true, summary: r.data.summary } : r;
      } else {
        if (!draft.repId) {
          result = { ok: false, error: "Choose who gets the lead." };
        } else {
          const r = await assignRepAction([row.leadId], draft.repId);
          const name = page.team.find((t) => t.id === draft.repId)?.name ?? "them";
          result = r.ok
            ? r.data.length
              ? {
                  ok: true,
                  summary:
                    row.reason === "no_owner"
                      ? `Assigned to ${name}. With an owner it follows the usual rules: called before, it still needs a decision; never called, it becomes ${name}'s first call.`
                      : `Assigned to ${name}. It still needs a decision (${DECISION_REASON_LABELS[row.reason]}), now on ${name}'s list.`,
                }
              : { ok: false, error: "The lead couldn't be assigned (it may be in Trash)." }
            : r;
        }
      }
      setBusy(null);
      if (!result.ok) {
        // A failed save keeps the draft and the row in place, with the reason.
        setErrors((e) => ({ ...e, [row.leadId]: result.error }));
        return;
      }
      toast({ message: `${row.organizationName}: ${result.summary}` });
      // Assigning keeps the need to decide: the row leaves only a list scoped to the old owner.
      const leaves = draft.mode !== "assign" || (page.owner !== "all" && page.owner !== draft.repId);
      if (leaves) advance(row, draft.mode, andNext);
      else {
        setActive(null);
        focusTarget.current = row.leadId;
      }
    });
  };

  // One request key per lead until it succeeds: a retry after a failure, or a second click, is the same request.
  const [recoverKeys, setRecoverKeys] = useState<Record<string, string>>({});
  const recover = (row: DecisionRow) => {
    if (busy || !row.recoverable) return;
    setBusy(row.leadId);
    const requestKey = recoverKeys[row.leadId] ?? newKey();
    setRecoverKeys((keys) => ({ ...keys, [row.leadId]: requestKey }));
    startTransition(async () => {
      const r = await recoverStepAction(row.leadId, { requestKey });
      setBusy(null);
      if (!r.ok) {
        setErrors((e) => ({ ...e, [row.leadId]: r.error }));
        return;
      }
      toast({ message: `${row.organizationName}: ${r.data.summary.split("\n")[0]}` });
      setRecoverKeys((keys) => Object.fromEntries(Object.entries(keys).filter(([id]) => id !== row.leadId)));
      advance(row, "schedule", false);
    });
  };

  const returnPath = `${DECISIONS_PATH}${search.toString() ? `?${search.toString()}` : ""}`;
  const showing = page.total === 0 ? 0 : (page.page - 1) * page.pageSize + 1;

  return (
    <div className="mt-5" data-decision-list={page.owner} aria-busy={navigating || undefined}>
      <Controls page={page} query={query} go={go} />

      {page.owners ? <OwnerPreview page={page} /> : null}

      <section aria-labelledby="decision-list-title" className="mt-5">
        <h2 id="decision-list-title" tabIndex={-1} className="text-lg font-bold outline-none">
          {query.reason ? DECISION_REASON_LABELS[query.reason] : "All reasons"} ·{" "}
          <span className="tabular-nums" data-decision-list-total={page.total - gone.size}>
            {(page.total - gone.size).toLocaleString("en-US")}
          </span>{" "}
          {page.total - gone.size === 1 ? "lead" : "leads"}
          <span className="sr-only"> ({page.ownerLabel})</span>
        </h2>
        {page.total > page.pageSize ? (
          <p className="mt-1 text-sm text-copy">
            Showing {showing}–{Math.min(page.total, page.page * page.pageSize)} of {page.total.toLocaleString("en-US")}.
          </p>
        ) : null}
        {shownRows.length === 0 ? (
          <p className="mt-3 rounded-panel bg-sheet p-4 text-base" data-decision-empty>
            {page.total - gone.size > 0
              ? "The rest of this list is on the other pages."
              : query.reason || query.q
                ? "No leads match. Nothing here needs a decision right now."
                : "Nothing needs a decision right now. Every lead in this view has a next step."}
          </p>
        ) : (
          <ol ref={list} className="mt-3 flex flex-col gap-3" aria-label="Leads needing a decision">
            {shownRows.map((row) => (
              <DecisionItem
                key={row.leadId}
                row={row}
                changedElsewhere={held?.row.leadId === row.leadId}
                now={now}
                canAssign={page.canAssign}
                team={page.team}
                active={active?.leadId === row.leadId ? active.draft : null}
                error={errors[row.leadId] || null}
                busy={busy === row.leadId}
                returnPath={returnPath}
                onOpen={(mode) => open(row, mode)}
                onDraft={(draft) => setActive({ leadId: row.leadId, draft })}
                onCancel={() => cancel(row)}
                onSave={(andNext) => save(row, andNext)}
                onRecover={() => recover(row)}
              />
            ))}
          </ol>
        )}
        <Pager page={page} go={go} />
      </section>
    </div>
  );
}

function Controls({ page, query, go }: { page: DecisionListPage; query: DecisionQuery; go: (next: Partial<DecisionQuery>) => void }) {
  const id = useId();
  const [q, setQ] = useState(query.q);
  const always: DecisionReason[] = ["attempted", "stale_step", "no_owner", "review_item", "stale_agreement", "nurture"];
  const shown = DECISION_REASONS.filter((r) => always.includes(r) || page.counts.byReason[r] > 0);
  const sortValue = `${query.sort}:${query.dir}`;
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-wrap gap-2" aria-label="Filter by reason">
        <li>
          <button
            type="button"
            onClick={() => go({ reason: null })}
            aria-pressed={!query.reason}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm ${!query.reason ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy"}`}
          >
            All reasons <span className="tabular-nums">{page.counts.total}</span>
          </button>
        </li>
        {shown.map((reason) => (
          <li key={reason}>
            <button
              type="button"
              onClick={() => go({ reason })}
              aria-pressed={query.reason === reason}
              data-decision-reason={reason}
              data-decision-count={page.counts.byReason[reason]}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm ${query.reason === reason ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy"}`}
            >
              {DECISION_REASON_LABELS[reason]} <span className="tabular-nums">{page.counts.byReason[reason]}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-end gap-3">
        {page.canChooseOwner ? (
          <div className="min-w-0">
            <label htmlFor={`${id}-owner`} className="text-sm">
              Whose leads
            </label>
            <select id={`${id}-owner`} value={page.owner} onChange={(e) => go({ owner: e.target.value })} className={`${CONTROL} sm:w-56`} data-decision-owner>
              <option value="all">Everyone</option>
              <option value="me">My leads</option>
              <option value="unassigned">Unassigned</option>
              {page.team.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <form
          role="search"
          className="flex min-w-0 flex-1 items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: q.trim() });
          }}
        >
          <div className="min-w-0 flex-1">
            <label htmlFor={`${id}-q`} className="text-sm">
              Search organization, contact or email
            </label>
            <input id={`${id}-q`} type="search" value={q} onChange={(e) => setQ(e.target.value)} className={CONTROL} data-decision-search />
          </div>
          <button type="submit" className={SECONDARY}>
            Search
          </button>
        </form>
        <div className="min-w-0">
          <label htmlFor={`${id}-sort`} className="text-sm">
            Sort
          </label>
          <select
            id={`${id}-sort`}
            value={sortValue}
            onChange={(e) => {
              const [sort, dir] = e.target.value.split(":") as [DecisionQuery["sort"], DecisionQuery["dir"]];
              go({ sort, dir });
            }}
            className={`${CONTROL} sm:w-64`}
            data-decision-sort
          >
            <option value="last_contact:asc">Last contact, oldest first</option>
            <option value="last_contact:desc">Last contact, newest first</option>
            <option value="organization:asc">Organization, A to Z</option>
            <option value="assigned:asc">Assigned, oldest first</option>
          </select>
        </div>
      </div>
    </div>
  );
}

/**
 * Point 6: the read-only preview for authorized users (admins): current
 * totals by owner and reason, each number opening the Organizations list
 * with the same filter (`?next=none&reason=…&rep=…`), a saved-view-able URL.
 */
function OwnerPreview({ page }: { page: DecisionListPage }) {
  const reasons: DecisionReason[] = DECISION_REASONS.filter(
    (r) => ["attempted", "stale_step", "no_owner", "review_item", "stale_agreement", "nurture"].includes(r) || page.counts.byReason[r] > 0,
  );
  const href = (ownerId: string | null, reason: DecisionReason | null) =>
    `/organizations?${leadQueryToParams({ ...EMPTY_QUERY, noNextStep: true, reason, reps: [ownerId ?? "unassigned"] }).toString()}`;
  const owners = page.owners ?? [];
  return (
    <details className="mt-4 rounded-panel border border-ruling bg-sheet p-3" data-decision-preview open={owners.length <= 8}>
      <summary className="min-h-9 cursor-pointer text-base font-bold">Totals by owner and reason (read only)</summary>
      <p className="mt-1 text-sm text-copy">
        Today&apos;s leads without a next step, by who owns them. Each number opens the Organizations list with that filter; nothing here changes a lead.
      </p>
      {owners.length === 0 ? (
        <p className="mt-2 text-sm" data-decision-preview-empty>
          No lead needs a decision. That is a real zero, not a missing count.
        </p>
      ) : (
        <div role="region" aria-label="Totals by owner and reason" tabIndex={0} className="mt-2 max-w-full overflow-x-auto">
          <table className="min-w-max border-separate border-spacing-0 text-sm">
            <thead>
              <tr className="text-left align-bottom text-copy">
                <th scope="col" className="sticky left-0 border-b border-ruling bg-sheet px-2 py-1 font-normal">
                  Owner
                </th>
                <th scope="col" className="border-b border-ruling px-2 py-1 text-right font-normal">
                  Total
                </th>
                {reasons.map((r) => (
                  <th key={r} scope="col" className="max-w-[9rem] border-b border-ruling px-2 py-1 text-right font-normal">
                    {DECISION_REASON_LABELS[r]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {owners.map((o) => (
                <tr key={o.ownerId ?? "unassigned"} data-preview-owner={o.ownerId ?? "unassigned"}>
                  <th scope="row" className="sticky left-0 border-t border-ruling bg-sheet px-2 py-1 text-left font-semibold">
                    {o.ownerName}
                  </th>
                  <td className="border-t border-ruling px-2 py-1 text-right tabular-nums">
                    <Link href={href(o.ownerId, null)} className="underline underline-offset-2" data-preview-total={o.total}>
                      {o.total}
                    </Link>
                  </td>
                  {reasons.map((r) => (
                    <td key={r} className="border-t border-ruling px-2 py-1 text-right tabular-nums">
                      {o.byReason[r] ? (
                        <Link href={href(o.ownerId, r)} className="underline underline-offset-2" data-preview-reason={r} data-preview-count={o.byReason[r]}>
                          {o.byReason[r]}
                        </Link>
                      ) : (
                        <span className="text-copy">0</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

function Pager({ page, go }: { page: DecisionListPage; go: (next: Partial<DecisionQuery>) => void }) {
  const last = Math.max(1, Math.ceil(page.total / page.pageSize));
  if (last <= 1) return null;
  return (
    <nav aria-label="Pages" className="mt-3 flex items-center gap-2 text-sm">
      <button type="button" className={SECONDARY} disabled={page.page <= 1} onClick={() => go({ page: page.page - 1 })}>
        Previous page
      </button>
      <span className="tabular-nums">
        Page {page.page} of {last}
      </span>
      <button type="button" className={SECONDARY} disabled={page.page >= last} onClick={() => go({ page: page.page + 1 })}>
        Next page
      </button>
    </nav>
  );
}

function DecisionItem({
  row,
  changedElsewhere = false,
  now,
  canAssign,
  team,
  active,
  error,
  busy,
  returnPath,
  onOpen,
  onDraft,
  onCancel,
  onSave,
  onRecover,
}: {
  row: DecisionRow;
  /** The lead left the list on the server (changed on another screen) while its form was open here. */
  changedElsewhere?: boolean;
  now: Date;
  canAssign: boolean;
  team: { id: string; name: string }[];
  active: Draft | null;
  error: string | null;
  busy: boolean;
  returnPath: string;
  onOpen: (mode: Mode) => void;
  onDraft: (draft: Draft) => void;
  onCancel: () => void;
  onSave: (andNext: boolean) => void;
  onRecover: () => void;
}) {
  const { openLead } = useWorkspace();
  const unknown = row.lastOutcome === OUTCOME_UNKNOWN;
  // The specific blocking item (the one the lead's state reads), alone on Review, with the way back.
  const reviewHref = row.reviewItem ? `/review?${new URLSearchParams({ item: row.reviewItem.id, from: returnPath }).toString()}` : null;
  return (
    <li className="rounded-panel bg-sheet p-4" data-decision-row={row.leadId} data-reason={row.reason}>
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
        <button
          type="button"
          onClick={() => openLead(row.leadId)}
          className="text-left text-base font-semibold wrap-break-word underline-offset-2 hover:underline"
          data-decision-focus
        >
          {row.organizationName}
        </button>
        <span className="text-sm text-copy">
          Status {statusLabel(row.status)} · Owner <span data-decision-owner-name>{row.ownerName ?? "Unassigned"}</span>
        </span>
      </div>
      <p className="mt-1 text-sm text-copy wrap-break-word">
        {[row.personName, row.phone ? formatPhone(row.phone) : null].filter(Boolean).join(" · ") || "No contact details"}
      </p>
      <p className="mt-2 text-[0.9375rem]">
        <span className="font-semibold" data-decision-reason-label>
          {DECISION_REASON_LABELS[row.reason]}.
        </span>{" "}
        {DECISION_REASON_DETAILS[row.reason]}
      </p>
      <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-copy">Last attempt</dt>
        <dd className="min-w-0 wrap-break-word" data-decision-last-contact={row.lastContactAt ?? ""}>
          {row.lastContactAt ? (
            <>
              {formatEastern(row.lastContactAt)} · <span data-decision-outcome>{row.lastOutcome}</span>
              {row.lastSource ? ` · ${ATTEMPT_SOURCE_LABELS[row.lastSource]}` : ""}
              {row.sameAttemptRecords > 0 ? ` (and ${row.sameAttemptRecords} more ${row.sameAttemptRecords === 1 ? "record" : "records"} of the same attempt)` : ""}
              {row.attempts > 1 ? ` · ${row.attempts} attempts on record` : ""}
            </>
          ) : (
            "No attempt recorded"
          )}
        </dd>
        <dt className="text-copy">Assigned</dt>
        <dd data-decision-assigned={row.assignedAt ?? ""}>
          {row.ownerId ? (row.assignedAt ? `${formatEastern(row.assignedAt)} to ${row.ownerName}` : `To ${row.ownerName} (when isn't recorded)`) : "Not assigned"}
        </dd>
      </dl>
      {row.notices.length ? (
        <ul className="mt-2 space-y-1 text-sm" aria-label="Earlier promises and restrictions">
          {row.notices.map((n, i) => (
            <li key={i} className={n.kind === "restriction" ? "text-stop" : "text-carbon"} data-decision-notice={n.kind}>
              {n.text}
            </li>
          ))}
        </ul>
      ) : null}

      {changedElsewhere && !error ? (
        <p className="mt-3 rounded-chip border border-slip bg-sheet px-3 py-2 text-sm" data-decision-changed>
          This lead changed on another screen and may no longer need a decision. Your draft is kept: saving checks it again, Cancel closes it.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 rounded-chip border border-stop bg-sheet px-3 py-2 text-[0.9375rem] font-semibold text-stop" data-decision-error>
          {error}
        </p>
      ) : null}

      {active ? (
        <DecisionForm row={row} now={now} draft={active} team={team} busy={busy} onDraft={onDraft} onCancel={onCancel} onSave={onSave} />
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {row.reason === "review_item" && reviewHref ? (
            <Link href={reviewHref} className={SECONDARY} data-decision-action="review-item">
              Open review item: {row.reviewItem!.label}
            </Link>
          ) : null}
          {row.recoverable ? (
            <button type="button" className={SECONDARY} disabled={busy} onClick={onRecover} data-decision-action="recover">
              Recover step (due {formatLongDate(row.recoverable.dueDate)})
            </button>
          ) : null}
          {row.reason !== "no_owner" || canAssign ? (
            <>
              {row.reason !== "no_owner" ? (
                <button type="button" className={SECONDARY} onClick={() => onOpen("schedule")} data-decision-action="schedule">
                  Schedule follow-up
                </button>
              ) : null}
              {canAssign ? (
                <button type="button" className={SECONDARY} onClick={() => onOpen("assign")} data-decision-action="assign">
                  Assign
                </button>
              ) : null}
              {row.reason !== "no_owner" ? (
                <button type="button" className={SECONDARY} onClick={() => onOpen("close")} data-decision-action="close">
                  Close with reason
                </button>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-copy">An admin, or a rep allowed to assign, gives this lead an owner.</p>
          )}
          {unknown || row.reason === "stale_agreement" || row.reason === "stale_step" ? (
            <button type="button" className={SECONDARY} onClick={() => openLead(row.leadId)} data-decision-action="history">
              Review history
            </button>
          ) : null}
        </div>
      )}
    </li>
  );
}

function DecisionForm({
  row,
  now,
  draft,
  team,
  busy,
  onDraft,
  onCancel,
  onSave,
}: {
  row: DecisionRow;
  now: Date;
  draft: Draft;
  team: { id: string; name: string }[];
  busy: boolean;
  onDraft: (draft: Draft) => void;
  onCancel: () => void;
  onSave: (andNext: boolean) => void;
}) {
  const id = useId();
  const submit = (andNext: boolean) => (event: React.FormEvent | React.MouseEvent) => {
    event.preventDefault();
    onSave(andNext);
  };
  const buttons = (
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={submit(false)} className={PRIMARY} data-decision-save>
        {busy ? "Saving…" : "Save"}
      </button>
      {draft.mode !== "assign" ? (
        <button type="button" disabled={busy} onClick={submit(true)} className={PRIMARY} data-decision-save-next>
          Save and next
        </button>
      ) : null}
      <button type="button" disabled={busy} onClick={onCancel} className={SECONDARY} data-decision-cancel>
        Cancel
      </button>
    </div>
  );

  if (draft.mode === "schedule") {
    const value = `${draft.date}T${draft.time}`;
    const due = parseEasternInput(value);
    const past = due ? due.getTime() <= now.getTime() : false;
    const owner = row.ownerName ?? "you";
    return (
      <form onSubmit={submit(false)} aria-label={`Schedule follow-up for ${row.organizationName}`} className="mt-3 space-y-3 rounded-panel bg-pad p-3" data-decision-form="schedule">
        <fieldset className="min-w-0">
          <legend className="text-sm font-semibold">Channel</legend>
          <div className="mt-1 flex flex-wrap gap-3">
            {(["call", "email"] as const).map((c) => {
              const allowed = c === "call" ? row.callable : row.emailAllowed;
              return (
                <label key={c} className={`inline-flex min-h-10 items-center gap-2 text-sm ${allowed ? "" : "text-copy"}`}>
                  <input
                    type="radio"
                    name={`${id}-channel`}
                    value={c}
                    checked={draft.channel === c}
                    disabled={!allowed}
                    onChange={() => onDraft({ ...draft, channel: c })}
                    data-decision-channel={c}
                  />
                  {SCHEDULE_CHANNEL_LABELS[c]}
                  {!allowed ? <span className="text-xs">({c === "call" ? "no usable phone" : "email not allowed or no address"})</span> : null}
                </label>
              );
            })}
          </div>
        </fieldset>
        <fieldset className="min-w-0">
          <legend className="text-sm font-semibold">When (US Eastern, ET)</legend>
          <div className="mt-1 grid grid-cols-1 gap-3 min-[22rem]:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor={`${id}-date`} className="text-sm">
                Day (ET)
              </label>
              <input id={`${id}-date`} type="date" required value={draft.date} onChange={(e) => onDraft({ ...draft, date: e.target.value })} className={CONTROL} data-decision-date />
            </div>
            <div className="min-w-0">
              <label htmlFor={`${id}-time`} className="text-sm">
                Time (ET)
              </label>
              <input id={`${id}-time`} type="time" required step={60} value={draft.time} onChange={(e) => onDraft({ ...draft, time: e.target.value })} className={CONTROL} data-decision-time />
            </div>
          </div>
          <AgreedPreview id={`${id}-lead-time`} value={value} zone={row.zone} />
        </fieldset>
        <div className="min-w-0">
          <label htmlFor={`${id}-note`} className="text-sm">
            Note for the task (optional)
          </label>
          <textarea id={`${id}-note`} rows={2} value={draft.note} onChange={(e) => onDraft({ ...draft, note: e.target.value })} className={`${CONTROL} py-2`} data-decision-note />
        </div>
        <p className="text-sm" aria-live="polite" data-decision-preview-line>
          {due && !past
            ? `This makes one ${draft.channel === "call" ? "follow-up call" : "follow-up email"} task for ${owner}, due ${formatEastern(due)}. Nothing is sent or dialed now, and the lead's status stays ${statusLabel(row.status)}.`
            : past
              ? "Choose a time after now."
              : "Choose a day and a time."}
        </p>
        {buttons}
      </form>
    );
  }

  if (draft.mode === "close") {
    return (
      <form onSubmit={submit(false)} aria-label={`Close ${row.organizationName} with a reason`} className="mt-3 space-y-3 rounded-panel bg-pad p-3" data-decision-form="close">
        <fieldset className="min-w-0">
          <legend className="text-sm font-semibold">Close as</legend>
          <div className="mt-1 flex flex-col gap-1">
            {CLOSE_STATUSES.map((s) => (
              <label key={s} className="inline-flex min-h-10 items-start gap-2 text-sm">
                <input type="radio" name={`${id}-status`} value={s} checked={draft.status === s} onChange={() => onDraft({ ...draft, status: s })} className="mt-1" data-decision-close-status={s} />
                <span>
                  <span className="font-semibold">{statusLabel(s)}</span>
                  <span className="block text-xs text-copy">{CLOSE_STATUS_HINTS[s]}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="min-w-0">
          <label htmlFor={`${id}-reason`} className="text-sm">
            Reason (required)
          </label>
          <textarea id={`${id}-reason`} rows={2} required value={draft.reason} onChange={(e) => onDraft({ ...draft, reason: e.target.value })} className={`${CONTROL} py-2`} data-decision-close-reason />
        </div>
        {buttons}
      </form>
    );
  }

  return (
    <form onSubmit={submit(false)} aria-label={`Assign ${row.organizationName}`} className="mt-3 space-y-3 rounded-panel bg-pad p-3" data-decision-form="assign">
      <div className="min-w-0">
        <label htmlFor={`${id}-rep`} className="text-sm">
          Give the lead to
        </label>
        <select id={`${id}-rep`} value={draft.repId} onChange={(e) => onDraft({ ...draft, repId: e.target.value })} className={`${CONTROL} sm:w-64`} data-decision-assign-rep>
          <option value="">Choose a person</option>
          {team
            .filter((t) => t.id !== row.ownerId)
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
        </select>
        <p className="mt-1 text-xs text-copy">
          {row.reason === "no_owner"
            ? "With an owner, the lead follows the usual rules: called before, it stays on this list under the new owner; never called, it becomes their first call."
            : `The lead keeps its reason (${DECISION_REASON_LABELS[row.reason]}) and moves to the new owner's list.`}
        </p>
      </div>
      {buttons}
    </form>
  );
}
