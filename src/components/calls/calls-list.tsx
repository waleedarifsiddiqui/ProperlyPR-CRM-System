"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { callDirectionLabel, callNumberLabel, formatCallDuration } from "@/lib/call-review";
import { coachingListLine } from "@/lib/call-scoring";
import {
  CALL_MATCH_LABELS,
  CALL_MATCHES,
  callQueryToParams,
  EMPTY_CALL_QUERY,
  hasCallFilters,
  NO_DISPOSITION,
  UNKNOWN_AGENT,
  type CallMatch,
  type CallPage,
  type CallQuery,
  type CallRow,
} from "@/lib/calls";
import { downloadLabel, EXPORT_LIMIT } from "@/lib/lead-query";
import type { TeamMember } from "@/lib/lead-types";
import { formatEasternMoment, formatShortDate } from "@/lib/time";
import { CallButton } from "@/components/leads/click-to-call";
import { FilterMenu, SearchBox } from "@/components/leads/filter-bar";
import { DoNotCallMark } from "@/components/leads/status";
import { SendToSheetButton } from "@/components/sheets/send-to-sheet";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * The Calls section's list (unit 2.3): JustCall's calls, newest first, with
 * search, filters by rep, date, disposition and match, paging and Download
 * CSV. Unit 2.3b adds the "Missed" filter and chip: incoming calls nobody
 * answered, listed here (not on Review) so someone can call back. Filters
 * live in the URL, as on Organizations. A table on wider screens; on phones
 * each call is a card, so nothing scrolls sideways.
 *
 * The page's server data is refreshed by LiveProvider when a call or a lead
 * changes, so new calls and AI notes appear without a reload. Nothing here
 * calls anyone: numbers are plain text.
 */

interface Props {
  page: CallPage;
  query: CallQuery;
  team: TeamMember[];
  dispositions: string[];
}

function useCallsNavigation() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const go = (next: CallQuery) => {
    const search = callQueryToParams(next).toString();
    startTransition(() => router.replace(search ? `/calls?${search}` : "/calls", { scroll: false }));
  };
  return { go, isPending };
}

function summarise(labels: string[]): string | null {
  if (labels.length === 0) return null;
  if (labels.length === 1) return labels[0];
  return `${labels[0]} and ${labels.length - 1} more`;
}

export function CallsList({ page, query, team, dispositions }: Props) {
  const { go, isPending } = useCallsNavigation();
  const set = (patch: Partial<CallQuery>) => go({ ...query, ...patch, page: 1 });
  const lastPage = Math.max(1, Math.ceil(page.total / page.pageSize));
  const exportParams = callQueryToParams({ ...query, page: 1 }).toString();
  const repName = (id: string) =>
    id === UNKNOWN_AGENT ? "Not a CRM user" : (team.find((t) => t.id === id)?.name ?? "Someone");
  const dispositionOptions = [
    ...dispositions.map((d) => ({ value: d, label: d })),
    // A disposition in the URL that no visible call has any more stays choosable.
    ...query.dispositions
      .filter((d) => d !== NO_DISPOSITION && !dispositions.some((x) => x.toLowerCase() === d.toLowerCase()))
      .map((d) => ({ value: d, label: d })),
    { value: NO_DISPOSITION, label: "No disposition" },
  ];
  const clear = () => go({ ...EMPTY_CALL_QUERY });
  // Run 4, R10: the calls' leads in the order shown (each once), for the slide-over's Previous and Next.
  useRegisterLeadSequence([
    ...new Set(
      page.rows.flatMap((call) => (call.organization.state === "visible" && !call.organization.inTrash ? [call.organization.leadId] : [])),
    ),
  ]);

  return (
    <div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" data-tour="calls-filters">
          <SearchBox
            value={query.q}
            onSearch={(q) => set({ q })}
            label="Search calls"
            placeholder="Search organization, person, phone"
          />
          <div className="flex flex-wrap items-center gap-2">
            <FilterMenu
              label="Rep"
              summary={summarise(query.reps.map(repName))}
              options={[
                // listTeam (src/server/team.ts) returns approved people only.
                ...team.map((t) => ({ value: t.id, label: t.name })),
                { value: UNKNOWN_AGENT, label: "Not a CRM user" },
              ]}
              selected={query.reps}
              onChange={(values) => set({ reps: values })}
            />
            <DateFilter from={query.from} to={query.to} onChange={(from, to) => set({ from, to })} />
            <FilterMenu
              label="Disposition"
              summary={summarise(query.dispositions.map((d) => (d === NO_DISPOSITION ? "No disposition" : d)))}
              options={dispositionOptions}
              selected={query.dispositions}
              onChange={(values) => set({ dispositions: values })}
            />
            <FilterMenu
              label="Match"
              summary={summarise(query.matches.map((m) => CALL_MATCH_LABELS[m]))}
              options={CALL_MATCHES.map((m) => ({ value: m, label: CALL_MATCH_LABELS[m] }))}
              selected={query.matches}
              onChange={(values) => set({ matches: values as CallMatch[] })}
            />
            {/* Unit 2.3b: incoming calls nobody answered, so someone can call back. */}
            <button
              type="button"
              aria-pressed={query.missed}
              data-filter="missed"
              onClick={() => set({ missed: !query.missed })}
              className={[
                "inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm",
                query.missed ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
              ].join(" ")}
            >
              Missed
            </button>
            {/* Unit 4.2: the Overview's call numbers open the list with these on (reporting.md 6). */}
            {/* Connected calls are outgoing ones, so Outgoing shows as on with it, and turning Outgoing off turns both off. */}
            <ToggleChip
              label="Outgoing"
              filter="outgoing"
              pressed={Boolean(query.outgoing || query.connected)}
              onClick={() => (query.outgoing || query.connected ? set({ outgoing: false, connected: false }) : set({ outgoing: true }))}
            />
            <ToggleChip label="Connected" filter="connected" pressed={Boolean(query.connected)} onClick={() => set({ connected: !query.connected })} />
            {hasCallFilters(query) ? (
              <button
                type="button"
                onClick={clear}
                className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
              >
                Clear filters
              </button>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:mt-5">
          <a
            href={`/api/calls/export${exportParams ? `?${exportParams}` : ""}`}
            download
            data-download-csv
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-left text-sm font-semibold text-sheet"
          >
            {downloadLabel(page.total)}
          </a>
          {/* Unit 6.5: the same export as a new Google Sheet in the person's Drive. */}
          <SendToSheetButton kind="calls" params={exportParams} />
        </div>
      </div>

      <p className="mt-3 text-sm text-copy" aria-live="polite">
        {page.total === 0
          ? "No calls"
          : `${page.total} ${page.total === 1 ? "call" : "calls"}${lastPage > 1 ? `, page ${page.page} of ${lastPage}` : ""}`}
        . Calls to do-not-call leads are downloaded without their contact details.
        {page.total > EXPORT_LIMIT
          ? ` One download holds ${EXPORT_LIMIT.toLocaleString("en-US")} rows, so it will have the newest ${EXPORT_LIMIT.toLocaleString("en-US")} of ${page.total.toLocaleString("en-US")}; filter further to get the rest.`
          : ""}
      </p>

      <div className={`mt-3 transition-opacity ${isPending ? "opacity-60" : ""}`} aria-busy={isPending} data-tour="calls-rows">
        {page.rows.length === 0 ? (
          <EmptyState filtered={hasCallFilters(query)} onClear={clear} />
        ) : (
          <table className="w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block">
            <caption className="sr-only">Calls, newest first</caption>
            <thead className="max-md:hidden">
              <tr className="text-left text-sm text-copy">
                {["When (ET)", "Organization", "Call", "Rep", "Duration", "Disposition", "From JustCall"].map((label) => (
                  <th key={label} scope="col" className="border-b border-ruling px-2 py-2 font-normal first:pl-3">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
              {page.rows.map((call) => (
                <CallRowView key={call.id} call={call} />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {lastPage > 1 ? (
        <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
          <button
            type="button"
            disabled={page.page <= 1}
            onClick={() => go({ ...query, page: page.page - 1 })}
            className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold disabled:opacity-50"
          >
            Previous page
          </button>
          <span className="text-sm text-copy">
            Page {page.page} of {lastPage}
          </span>
          <button
            type="button"
            disabled={page.page >= lastPage}
            onClick={() => go({ ...query, page: page.page + 1 })}
            className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold disabled:opacity-50"
          >
            Next page
          </button>
        </nav>
      ) : null}
    </div>
  );
}

function CallRowView({ call }: { call: CallRow }) {
  const cell = "border-b border-ruling px-2 py-2.5 align-top max-md:border-0 max-md:p-0";
  const has = [
    call.hasRecording ? "Recording" : null,
    call.hasAiNotes ? "AI notes" : null,
    call.hasTranscript ? "Transcript" : null,
  ].filter((x): x is string => x !== null);
  return (
    <tr
      data-call-row={call.id}
      data-lead-row={call.organization.state === "visible" ? call.organization.leadId : undefined}
      className="bg-sheet hover:bg-pad max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:rounded-panel max-md:p-3"
    >
      <td className={`${cell} pl-3 max-md:col-span-2 max-md:text-sm max-md:text-copy md:whitespace-nowrap`} data-cell="when">
        {call.startedAt ? formatEasternMoment(call.startedAt) : "Time not known yet"}
      </td>
      <td className={`${cell} max-md:col-span-2`} data-cell="organization">
        <CallOrganizationCell call={call} />
      </td>
      <td className={`${cell} max-md:text-sm`} data-cell="call">
        <span className="block">{call.direction ? callDirectionLabel(call.direction) : "Call"}</span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-copy tabular-nums">{call.phone ? callNumberLabel(call.phone) : "Number not known"}</span>
          {/* Unit 3.26 (sales-small-fixes.md 5): call the lead back from the row (its own number, through the
              server's checks); none for another rep's or a trashed lead, a do-not-call or paused one, or no phone. */}
          {call.organization.state === "visible" && !call.organization.inTrash ? (
            <CallButton
              lead={{
                id: call.organization.leadId,
                organizationName: call.organization.organizationName,
                phone: call.organization.phone ?? null,
                outreachBlock: call.organization.outreachBlock ?? (call.organization.doNotCall ? "do_not_call" : null),
              }}
              variant="icon"
            />
          ) : null}
        </span>
      </td>
      <td className={`${cell} max-md:text-right max-md:text-sm`} data-cell="rep">
        {call.agent ? (
          call.agentIsUser ? (
            call.agent
          ) : (
            <span className="break-all">
              {call.agent} <span className="text-copy">(not a CRM user)</span>
            </span>
          )
        ) : (
          <span className="text-copy">Not known</span>
        )}
      </td>
      <td className={`${cell} max-md:text-sm md:whitespace-nowrap`} data-cell="duration">
        <span className="text-copy md:hidden">Duration </span>
        {formatCallDuration(call.durationSeconds)}
      </td>
      <td className={`${cell} max-md:text-right max-md:text-sm`} data-cell="disposition">
        {call.disposition ? <span className="break-words">{call.disposition}</span> : <span className="text-copy">No disposition</span>}
        {/* Unit 3.11: how many of the call script's questions the rep ticked on this call. */}
        {call.script ? (
          <span className="block text-sm text-copy" data-call-script-count>
            Asked {call.script.asked} of {call.script.total}
          </span>
        ) : null}
        {/* Unit 4.6: the coaching score in short (the call's rep and admins only); the full notes are on the lead's Calls panel. */}
        {call.coaching ? (
          <span className="block text-sm text-copy" data-call-coaching>
            {coachingListLine(call.coaching)}
          </span>
        ) : null}
      </td>
      <td className={`${cell} max-md:col-span-2`} data-cell="has">
        {has.length ? (
          <ul aria-label="From JustCall" className="flex flex-wrap gap-1.5" data-tour="calls-from-justcall">
            {has.map((label) => (
              <li key={label} data-has={label} className="rounded-chip border border-ruling px-2 py-0.5 text-sm">
                {label}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-sm text-copy">No recording or AI notes</span>
        )}
      </td>
    </tr>
  );
}

function CallOrganizationCell({ call }: { call: CallRow }) {
  const org = call.organization;
  const { openLead } = useWorkspace();
  return (
    <div className="min-w-0">
      {org.state === "visible" ? (
        <>
          {org.inTrash ? (
            // A lead in Trash doesn't open in the slide-over; its record says so and offers Restore.
            <Link
              href={`/organizations/${org.organizationId}`}
              className="font-semibold wrap-break-word underline-offset-2 hover:underline"
            >
              {org.organizationName}
            </Link>
          ) : (
            // Run 4, R10: a lead in a list opens in the slide-over only.
            <button
              type="button"
              onClick={() => openLead(org.leadId)}
              data-call-lead
              className="text-left font-semibold wrap-break-word underline-offset-2 hover:underline"
            >
              {org.organizationName}
            </button>
          )}
          <p className="text-sm text-copy">
            {org.personName ?? "No contact name"}
            {org.doNotCall ? (
              <span className="ml-2 align-middle">
                <DoNotCallMark />
              </span>
            ) : null}
            {org.inTrash ? <span className="ml-2 align-middle font-semibold">In Trash</span> : null}
          </p>
        </>
      ) : org.state === "other_rep" ? (
        <p className="text-copy">Another rep&apos;s organization</p>
      ) : (
        <p className="text-copy">No organization</p>
      )}
      {call.missed ? (
        <p className="mt-1">
          {/* A missed call that matched no lead has no Review item (unit 2.3b): a plain chip, no link. */}
          <span
            data-call-missed
            className="inline-flex min-h-8 max-w-full items-center rounded-chip border border-ruling px-2 text-sm break-words"
          >
            <span className="font-semibold">Missed</span>
            {call.missed.label ? <span className="text-copy">&nbsp;· {call.missed.label}</span> : null}
          </span>
        </p>
      ) : null}
      {call.match !== "matched" && !(call.missed && call.match === "unmatched" && !call.reviewReason) ? (
        <p className="mt-1">
          {call.reviewReason ? (
            <Link
              href={`/review?reason=${call.reviewReason}`}
              data-call-status={call.match}
              className="inline-flex min-h-8 items-center rounded-chip border border-carbon px-2 text-sm font-semibold underline-offset-2 hover:underline"
            >
              {CALL_MATCH_LABELS[call.match]}
              <span className="sr-only">: sort it out on Review</span>
            </Link>
          ) : (
            <span
              data-call-status={call.match}
              className="inline-flex min-h-8 items-center rounded-chip border border-ruling px-2 text-sm text-copy"
            >
              {CALL_MATCH_LABELS[call.match]}
            </span>
          )}
        </p>
      ) : null}
    </div>
  );
}

/** An on/off filter chip, as Missed is drawn. */
function ToggleChip({ label, filter, pressed, onClick }: { label: string; filter: string; pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      data-filter={filter}
      onClick={onClick}
      className={[
        "inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm",
        pressed ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
      ].join(" ")}
    >
      {label}
    </button>
  );
}

function EmptyState({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
      {filtered ? (
        <>
          <p className="text-base font-semibold">No calls match these filters</p>
          <p className="mt-1 text-sm text-copy">Clear the filters, or search for an organization, a person or a phone number.</p>
          <button type="button" onClick={onClear} className="mt-4 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
            Clear filters
          </button>
        </>
      ) : (
        <>
          <p className="text-base font-semibold">No calls yet</p>
          <p className="mx-auto mt-1 max-w-[50ch] text-sm text-copy">
            Calls appear here as soon as JustCall reports them: the ones you make or take, and the calls on your organizations.
          </p>
        </>
      )}
    </div>
  );
}

/**
 * The Date chip: calls from one Eastern date to another (either end may be
 * open). Unit 5.1's Sales inbox uses it too, with its own `hint`.
 */
export function DateFilter({
  from,
  to,
  onChange,
  hint = "Calls on these days, US Eastern time.",
}: {
  from: string | null;
  to: string | null;
  onChange: (from: string | null, to: string | null) => void;
  hint?: string;
}) {
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState(from ?? "");
  const [draftTo, setDraftTo] = useState(to ?? "");
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        rootRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const summary =
    from && to
      ? from === to
        ? formatShortDate(from)
        : `${formatShortDate(from)} to ${formatShortDate(to)}`
      : from
        ? `From ${formatShortDate(from)}`
        : to
          ? `Until ${formatShortDate(to)}`
          : null;

  return (
    <div ref={rootRef} className="sm:relative">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setDraftFrom(from ?? "");
          setDraftTo(to ?? "");
          setOpen((o) => !o);
        }}
        className={[
          "inline-flex min-h-10 max-w-[16rem] items-center gap-1.5 rounded-chip border px-3 text-sm",
          summary ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
        ].join(" ")}
      >
        <span className="truncate">{summary ? `Date: ${summary}` : "Date"}</span>
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6">
          <path d="M3 4.5l3 3 3-3" />
        </svg>
      </button>
      {open ? (
        <form
          id={panelId}
          role="group"
          aria-label="Date"
          onSubmit={(event) => {
            event.preventDefault();
            onChange(draftFrom || null, draftTo || null);
            setOpen(false);
          }}
          className="fixed inset-x-3 bottom-3 z-[41] animate-rise rounded-panel border border-ruling bg-sheet p-3 shadow-[0_16px_40px_rgb(18_21_49/0.25)] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:mt-1 sm:w-72"
        >
          <p className="text-sm text-copy">{hint}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <label className="min-w-0 text-sm">
              From
              <input
                type="date"
                value={draftFrom}
                onChange={(event) => setDraftFrom(event.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-base"
              />
            </label>
            <label className="min-w-0 text-sm">
              To
              <input
                type="date"
                value={draftTo}
                onChange={(event) => setDraftTo(event.target.value)}
                className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-base"
              />
            </label>
          </div>
          <div className="mt-3 flex justify-between gap-2 border-t border-ruling pt-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onChange(null, null);
              }}
              className="min-h-10 rounded-chip px-2 text-sm text-copy hover:text-carbon"
            >
              Clear
            </button>
            <button type="submit" className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
              Show these days
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
