"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { attachCallAction, createLeadFromCallAction, wrongNumberCallAction } from "@/app/actions/review";
import { callReviewTitle } from "@/lib/call-review";
import type { CallCandidateView, CallReviewView, ReviewItemView } from "@/lib/import-types";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { formatEasternMoment } from "@/lib/time";
import { DoNotCallMark, StatusTag } from "@/components/leads/status";
import { useLocalChanges } from "@/components/workspace/live";
import { CallDetails } from "./call-details";

/**
 * Runs one of a row's actions: the row leaves the list at once and comes back
 * if the server refuses (src/components/review/review-list.tsx).
 */
export type RunReviewAction = <T>(
  item: ReviewItemView,
  perform: () => Promise<ActionResult<T>>,
  done: (data: T) => string,
) => void;

const button =
  "min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const primary = "min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet disabled:opacity-60";

/**
 * A call that matched no lead (`unmatched_call`) or several
 * (`multi_match_call`) on Review (unit 2.2): what the call was, and the ways
 * to sort it out. Only admins and the rep who made or took the call see it
 * (src/server/review.ts); the server checks again on every action.
 *
 * - Attach to lead: several matches list the organizations with the number
 *   (another rep's without a name); either kind can search the organizations
 *   the person may see. Attaching applies the call's disposition as a live
 *   match would.
 * - Add organization from this call: the Add organization form with the
 *   phone filled in; saving attaches the call to the new lead.
 * - Create lead from this call (unit 2.17, `unmatched_call` only): in one
 *   press, a New lead named after JustCall's contact name (else the number),
 *   assigned to the rep who made the call, with the call attached
 *   (src/server/lead-from-call.ts). Shown to whoever may sort the item out:
 *   admins and the calling rep.
 * - Wrong number: no organization changes.
 * - Mark resolved, as for any item.
 */
export function CallReviewItem({
  item,
  call,
  busy,
  run,
  onResolve,
}: {
  item: ReviewItemView;
  call: CallReviewView;
  busy: boolean;
  run: RunReviewAction;
  onResolve: () => void;
}) {
  const reason = item.reason === "multi_match_call" ? "multi_match_call" : "unmatched_call";
  const title = callReviewTitle(reason, call);
  const [mode, setMode] = useState<null | "search" | "wrong">(null);
  const local = useLocalChanges();
  const id = useId();

  const attach = (leadId: string, name: string) =>
    run(
      item,
      () => attachCallAction(item.id, leadId),
      (data) => {
        if (data.lead) local.apply(data.lead);
        return `Attached the call to ${name}.`;
      },
    );

  const wrongNumber = () => run(item, () => wrongNumberCallAction(item.id), () => "Marked the call a wrong number.");

  // Unit 2.17: one click makes a New lead from the call's number and JustCall's name for the contact.
  const canCreateLead = reason === "unmatched_call" && item.canResolve && /^\d{10}$/.test(call.phone ?? "");
  const createLead = () =>
    run(
      item,
      () => createLeadFromCallAction(item.id),
      (data) => {
        if (data.lead) local.apply(data.lead);
        const others = data.alsoAttached
          ? ` ${data.alsoAttached === 1 ? "1 other call" : `${data.alsoAttached} other calls`} to the number went to it too.`
          : "";
        return `Created ${data.organizationName} from the call.${others}`;
      },
    );

  const hidden = call.candidates.filter((c) => !c.visible).length;
  const visible = call.candidates.filter((c) => c.visible);

  return (
    // `id`: a notification about this call (unit 3.2a, notifications.md rule 8) links here (`#review-item-…`).
    <li
      id={`review-item-${item.id}`}
      data-review-item={item.id}
      data-call-item={call.callId}
      className="scroll-mt-24 px-4 py-3 target:bg-slip-wash target:shadow-[inset_3px_0_0_var(--color-slip)]"
    >
      <p className="font-semibold break-words" id={`${id}-title`}>
        {title}
      </p>
      <p className="mt-0.5 text-xs text-copy">On Review since {formatEasternMoment(item.createdAt)}</p>
      <CallDetails call={call} />

      {reason === "multi_match_call" ? (
        <section className="mt-3 min-w-0" aria-label="Organizations with this number">
          <p className="text-sm font-semibold">Organizations with this number</p>
          {call.candidates.length === 0 ? (
            <p className="mt-1 text-sm text-copy">None of them is outside Trash any more. Search for the organization instead.</p>
          ) : (
            <ul className="mt-1 divide-y divide-ruling rounded-panel border border-ruling">
              {visible.map((c) => (
                <Candidate
                  key={c.leadId}
                  candidate={c}
                  disabled={busy || !item.canResolve}
                  canAct={item.canResolve}
                  onAttach={() => attach(c.leadId!, c.organizationName ?? "the organization")}
                />
              ))}
              {hidden > 0 ? (
                <li className="px-3 py-2 text-[0.9375rem] text-copy" data-candidate-hidden>
                  {hidden === 1
                    ? "An organization assigned to another rep"
                    : `${hidden} organizations assigned to other reps`}
                </li>
              ) : null}
            </ul>
          )}
          {call.candidateCount > call.candidates.length ? (
            <p className="mt-1 text-xs text-copy">
              {call.candidateCount} had the number when the call came in; the others are in Trash or not listed.
            </p>
          ) : null}
        </section>
      ) : null}

      {item.canResolve ? (
        <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-labelledby={`${id}-title`}>
          <button
            type="button"
            className={reason === "unmatched_call" ? primary : button}
            disabled={busy}
            aria-expanded={mode === "search"}
            onClick={() => setMode(mode === "search" ? null : "search")}
          >
            {reason === "unmatched_call" ? "Attach to lead" : "Another organization"}
          </button>
          {canCreateLead ? (
            <button type="button" className={button} disabled={busy} onClick={createLead} data-create-lead-from-call>
              Create lead from this call
            </button>
          ) : null}
          <Link href={`/organizations/new?fromCall=${call.callId}`} className={`${button} inline-flex items-center`}>
            Add organization from this call
          </Link>
          <button
            type="button"
            className={button}
            disabled={busy}
            aria-expanded={mode === "wrong"}
            onClick={() => setMode(mode === "wrong" ? null : "wrong")}
          >
            Wrong number
          </button>
          <button type="button" className={button} disabled={busy} onClick={onResolve} aria-label={`Mark resolved: ${title}`}>
            Mark resolved
          </button>
        </div>
      ) : (
        <p className="mt-3 text-xs text-copy">An admin or the rep who made or took the call sorts this out.</p>
      )}

      {mode === "wrong" && item.canResolve ? (
        <div
          role="group"
          aria-label="Mark this call a wrong number?"
          className="mt-3 rounded-panel border border-ruling bg-pad p-3"
        >
          <p className="text-[0.9375rem]">
            The call reached the wrong person. It stays in the call records and no organization changes.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={busy} onClick={wrongNumber}>
              Mark wrong number
            </button>
            <button type="button" className={button} onClick={() => setMode(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {mode === "search" && item.canResolve ? (
        <AttachSearch disabled={busy} onAttach={(lead) => attach(lead.id, lead.organizationName)} />
      ) : null}
    </li>
  );
}

function Candidate({
  candidate,
  disabled,
  canAct,
  onAttach,
}: {
  candidate: CallCandidateView;
  disabled: boolean;
  canAct: boolean;
  onAttach: () => void;
}) {
  return (
    <li className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between" data-candidate={candidate.leadId}>
      <div className="min-w-0">
        <p className="font-semibold break-words">{candidate.organizationName}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-copy">
          {candidate.status ? <StatusTag status={candidate.status} /> : null}
          {candidate.doNotCall ? <DoNotCallMark /> : null}
          <span>{candidate.assignedRepName ? `Assigned to ${candidate.assignedRepName}` : "Unassigned"}</span>
        </p>
      </div>
      {canAct ? (
        <button
          type="button"
          className={`${primary} shrink-0`}
          disabled={disabled}
          onClick={onAttach}
          aria-label={`Attach to ${candidate.organizationName}`}
        >
          Attach
        </button>
      ) : null}
    </li>
  );
}

/**
 * Find an organization to attach the call to: the command palette's search
 * (GET /api/search), so only organizations the person may see, by name,
 * person, email or a phone number written like one.
 */
export function AttachSearch({
  disabled,
  onAttach,
  label = "Search organizations to attach the call to",
}: {
  disabled: boolean;
  onAttach: (lead: LeadSummary) => void;
  /** Unit 5.4: the same search attaches an email. */
  label?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ q: string; leads: LeadSummary[] } | null>(null);
  const term = query.trim();

  useEffect(() => {
    if (term.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) return;
        const body = (await response.json()) as { leads: LeadSummary[] };
        setResults({ q: term, leads: body.leads });
      } catch {
        // Aborted by the next keystroke, or offline: keep the last results.
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term]);

  const current = results && results.q === term ? results.leads : null;
  return (
    <div className="mt-3 rounded-panel border border-ruling bg-pad p-3" data-attach-search>
      <label htmlFor={`${id}-q`} className="text-sm font-semibold">
        {label}
      </label>
      <input
        id={`${id}-q`}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Name, person, email or phone"
        autoComplete="off"
        className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
      />
      {term.length < 2 ? (
        <p className="mt-2 text-sm text-copy">Type at least two letters, or a phone number.</p>
      ) : current === null ? (
        <p className="mt-2 text-sm text-copy" aria-live="polite">
          Searching
        </p>
      ) : current.length === 0 ? (
        <p className="mt-2 text-sm text-copy" aria-live="polite">
          No organization you can see matches.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-ruling rounded-panel bg-sheet" aria-label="Organizations found">
          {current.map((lead) => (
            <li key={lead.id} className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-semibold break-words">{lead.organizationName}</p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-copy">
                  <StatusTag status={lead.status} />
                  {lead.doNotCall ? <DoNotCallMark /> : null}
                  {lead.phone ? <span>{formatPhone(lead.phone)}</span> : null}
                  <span>{lead.assignedRepName ? `Assigned to ${lead.assignedRepName}` : "Unassigned"}</span>
                </p>
              </div>
              <button
                type="button"
                className={`${primary} shrink-0`}
                disabled={disabled}
                onClick={() => onAttach(lead)}
                aria-label={`Attach to ${lead.organizationName}`}
              >
                Attach
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
