"use client";

import { startTransition, useCallback, useState } from "react";
import { assignRepAction, bulkChangeStatusAction } from "@/app/actions/leads";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import { downloadLabel, EXPORT_LIMIT, leadQueryToParams, matchesQuery, type LeadQuery, type SortKey } from "@/lib/lead-query";
import type { ImportBatchOption } from "@/lib/import-types";
import type { LeadPage, LeadSummary, TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import { PIPELINE_ORDER, STATUS_META, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { isWarmLead, obligationOf } from "@/lib/obligation";
import { ObligationDue, ObligationLine, StateTag } from "./obligation-parts";
import { leadHalfText, TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { TypedDeleteConfirm } from "@/components/trash/typed-delete-confirm";
import { useTrashActions } from "@/components/trash/use-trash-actions";
import { useFlashKey, useLiveLeads, useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { describeJustCallExport, type JustCallExportResult } from "@/lib/justcall-export";
import { describeInstantlyAdd, type InstantlyAddResult } from "@/lib/instantly-campaigns";
import { CallButton } from "./click-to-call";
import { FilterBar, useQueryNavigation } from "./filter-bar";
import { CampaignPicker, InstantlyAddPanel, useInstantlyAdd } from "./instantly-campaign";
import { JustCallExportPanel, JustCallMark, useJustCallExport } from "./justcall-export";
import { DialerAddPanel, DialerCampaignPicker, useDialerAdd, useDialerCreate } from "./sales-dialer";
import { describeDialerAdd, type DialerAddResult } from "@/lib/sales-dialer";
import { SavedViews } from "./saved-views";
import { DoNotCallMark, StatusTag } from "./status";

/**
 * The lead list as a table: sortable columns, filter chips, search, saved
 * views, bulk select with a sticky action bar, and Download CSV of the
 * current filter. Rows update live. On phones each row becomes a card, so
 * nothing scrolls sideways.
 */

interface Props {
  page: LeadPage;
  query: LeadQuery;
  today: string;
  basePath: string;
  team: TeamMember[];
  canAssign: boolean;
  userId: string;
  statusOptions: readonly LeadStatus[];
  /**
   * Run 2 (R01): the Interested list. A lead belongs while it has one of these
   * warm statuses or a warm open obligation (an email request kept after a
   * reset to New), as the server's `warmWhere` decides; live updates check the same.
   */
  warmStatuses?: readonly LeadStatus[];
  /** CSV imports for the batch filter (every import for admins, their own for a rep). */
  batches?: ImportBatchOption[];
  /**
   * The working columns (Interested leads, unit 1.6): next step, due time and
   * agreed time each get a column, shown on phone cards too, and the agreed
   * time can be sorted. Run 2: next step and due time are the lead's current
   * obligation (the shared rule), never the stored cold step. The agreed time
   * shows in US Eastern, with the lead's time under it (unit 3.15).
   */
  workColumns?: boolean;
  /**
   * Admins: "Move to Trash" in the bulk bar (unit 1.7). Reps move one
   * organization at a time, from its record or the slide-over.
   */
  canBulkTrash?: boolean;
}

const SORTABLE: { key: SortKey; label: string }[] = [
  { key: "organization", label: "Organization" },
  { key: "status", label: "Status" },
  { key: "rep", label: "Rep" },
  { key: "state", label: "State" },
  { key: "due", label: "Due" },
];

const SORT_LABELS: Record<SortKey, string> = {
  organization: "Organization",
  status: "Status",
  rep: "Rep",
  state: "State",
  due: "Due",
  agreed: "Agreed time",
  updated: "Last change",
};

export function SmartTable({
  page,
  query,
  today,
  basePath,
  team,
  canAssign,
  userId,
  statusOptions,
  warmStatuses,
  batches,
  workColumns = false,
  canBulkTrash = false,
}: Props) {
  const { go, isPending } = useQueryNavigation(basePath);
  const include = useCallback(
    (lead: LeadSummary) => matchesQuery(lead, query, today) && (!warmStatuses || isWarmLead(lead, warmStatuses)),
    [query, today, warmStatuses],
  );
  const rows = useLiveLeads(page.rows, include, { addNew: false });
  // Run 4, R10: the rows as shown (filter, search, sort), for the slide-over's Previous and Next.
  useRegisterLeadSequence(rows.map((r) => r.id));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // What the last Export to JustCall from the bulk bar did (unit 2.4).
  const [exportResult, setExportResult] = useState<JustCallExportResult | null>(null);
  // What the last "Add to Instantly campaign" from the bulk bar did (unit 2.8).
  const [instantlyResult, setInstantlyResult] = useState<InstantlyAddResult | null>(null);
  // What the last "Add to Sales Dialer" from the bulk bar did (unit 2.16).
  const [dialerResult, setDialerResult] = useState<DialerAddResult | null>(null);
  const visibleSelected = rows.filter((r) => selected.has(r.id));
  const allSelected = rows.length > 0 && visibleSelected.length === rows.length;
  const params = leadQueryToParams(query).toString();
  const exportSearch = leadQueryToParams({ ...query, page: 1 });
  // Run 2 (R01): Interested's download is its own list (warm status or warm obligation).
  if (warmStatuses) exportSearch.set("list", "interested");
  const exportParams = exportSearch.toString();
  const lastPage = Math.max(1, Math.ceil(page.total / page.pageSize));

  const sortBy = (key: SortKey) => {
    const dir = query.sort === key && query.dir === "asc" ? "desc" : "asc";
    go({ ...query, sort: key, dir, page: 1 });
  };

  return (
    <div className="group">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <FilterBar
          query={query}
          onChange={go}
          team={team}
          statusOptions={statusOptions}
          batches={batches}
        />
        <div className="mt-0 flex flex-wrap items-center gap-2 sm:mt-5">
          <SavedViews userId={userId} basePath={basePath} params={params} />
          <a
            href={`/api/leads/export${exportParams ? `?${exportParams}` : ""}`}
            download
            data-download-csv
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-left text-sm font-semibold text-sheet"
          >
            {downloadLabel(page.downloadable)}
          </a>
        </div>
      </div>

      <p className="mt-3 text-sm text-copy" aria-live="polite">
        {page.total === 0
          ? "No leads"
          : `${page.total} ${page.total === 1 ? "lead" : "leads"}${lastPage > 1 ? `, page ${page.page} of ${lastPage}` : ""}`}
        . Do-not-call leads are left out of downloads.
        {page.downloadable > EXPORT_LIMIT
          ? ` One download holds ${EXPORT_LIMIT.toLocaleString("en-US")} rows, so it will have the first ${EXPORT_LIMIT.toLocaleString("en-US")} of ${page.downloadable.toLocaleString("en-US")}; filter further to get the rest.`
          : ""}
      </p>

      {exportResult ? <JustCallExportPanel result={exportResult} onClose={() => setExportResult(null)} /> : null}
      {instantlyResult ? <InstantlyAddPanel result={instantlyResult} onClose={() => setInstantlyResult(null)} /> : null}
      {dialerResult ? <DialerAddPanel result={dialerResult} onClose={() => setDialerResult(null)} /> : null}

      <div className={`mt-3 transition-opacity ${isPending ? "opacity-60" : ""}`} aria-busy={isPending}>
        {rows.length === 0 ? (
          <EmptyState onClear={() => go({ ...query, q: "", statuses: [], states: [], reps: [], due: null, batch: null, page: 1 })} />
        ) : (
          <table className="w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block">
            <caption className="sr-only">Leads, sorted by {SORT_LABELS[query.sort].toLowerCase()}</caption>
            <thead className="max-md:hidden">
              <tr className="text-left text-sm text-copy">
                <th scope="col" className="w-10 border-b border-ruling py-2 pl-3">
                  <input
                    type="checkbox"
                    aria-label="Select all leads on this page"
                    checked={allSelected}
                    onChange={() =>
                      setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))
                    }
                    className="size-4 accent-carbon"
                  />
                </th>
                {workColumns ? (
                  <>
                    <SortHeader sortKey="organization" query={query} onSort={sortBy} />
                    <SortHeader sortKey="status" query={query} onSort={sortBy} />
                    <SortHeader sortKey="rep" query={query} onSort={sortBy} />
                    <SortHeader sortKey="state" query={query} onSort={sortBy} />
                    <th scope="col" className="border-b border-ruling px-2 py-2 font-normal">
                      Next step
                    </th>
                    <SortHeader sortKey="due" query={query} onSort={sortBy} />
                    <SortHeader sortKey="agreed" query={query} onSort={sortBy} label="Agreed time" />
                  </>
                ) : (
                  <>
                    {SORTABLE.map((col) => (
                      <SortHeader
                        key={col.key}
                        sortKey={col.key}
                        query={query}
                        onSort={sortBy}
                      />
                    ))}
                    <th scope="col" className="border-b border-ruling px-2 py-2 font-normal max-xl:hidden">
                      Next step
                    </th>
                  </>
                )}
                <th scope="col" className="border-b border-ruling px-2 py-2 font-normal max-xl:hidden">
                  Phone
                </th>
              </tr>
            </thead>
            <tbody className="max-md:flex max-md:flex-col max-md:gap-2">
              {rows.map((lead) => (
                <LeadRow
                  key={lead.id}
                  lead={lead}
                  today={today}
                  workColumns={workColumns}
                  selected={selected.has(lead.id)}
                  onSelect={(on) =>
                    setSelected((current) => {
                      const next = new Set(current);
                      if (on) next.add(lead.id);
                      else next.delete(lead.id);
                      return next;
                    })
                  }
                />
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

      {visibleSelected.length > 0 ? (
        <BulkBar
          leads={visibleSelected}
          team={team}
          canAssign={canAssign}
          canTrash={canBulkTrash}
          statusOptions={PIPELINE_ORDER}
          onDone={() => setSelected(new Set())}
          onExported={setExportResult}
          onInstantly={setInstantlyResult}
          onDialer={setDialerResult}
        />
      ) : null}
    </div>
  );
}

function SortHeader({
  sortKey,
  query,
  onSort,
  label = SORT_LABELS[sortKey],
  className = "",
}: {
  sortKey: SortKey;
  query: LeadQuery;
  onSort: (key: SortKey) => void;
  label?: string;
  className?: string;
}) {
  const active = query.sort === sortKey;
  return (
    <th
      scope="col"
      aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"}
      className={`border-b border-ruling py-1 font-normal ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className="inline-flex min-h-9 items-center gap-1 rounded-chip px-2 text-left hover:bg-wash hover:text-carbon"
      >
        {label}
        <SortMark active={active} dir={query.dir} />
      </button>
    </th>
  );
}

function SortMark({ active, dir }: { active: boolean; dir: "asc" | "desc" }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className={`size-3 ${active ? "text-carbon" : "opacity-30"}`} fill="currentColor">
      {active && dir === "desc" ? <path d="M2 4h8L6 9z" /> : <path d="M2 8h8L6 3z" />}
    </svg>
  );
}

function LeadRow({
  lead,
  today,
  workColumns,
  selected,
  onSelect,
}: {
  lead: LeadSummary;
  today: string;
  workColumns: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
}) {
  const { openLead } = useWorkspace();
  const flashKey = useFlashKey(lead.id);
  // Run 2: next step, due time and state come from the lead's obligation (the shared rule).
  const obligation = obligationOf(lead);
  const agreedToday = lead.agreedTime && easternDate(new Date(lead.agreedTime)) === today;
  const zone = useLeadZone(lead);
  const cell = "border-b border-ruling px-2 py-2.5 align-top max-md:border-0 max-md:p-0";

  return (
    <tr
      key={flashKey}
      data-lead-row={lead.id}
      className={[
        "bg-sheet max-md:relative max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:rounded-panel max-md:p-3 max-md:pl-11",
        selected ? "bg-wash" : "hover:bg-pad",
        flashKey ? "animate-flash" : "",
      ].join(" ")}
    >
      <td className={`${cell} w-10 pl-3 max-md:absolute max-md:top-3.5 max-md:left-3`}>
        <input
          type="checkbox"
          aria-label={`Select ${lead.organizationName}`}
          checked={selected}
          onChange={(event) => onSelect(event.target.checked)}
          className="size-4 accent-carbon"
        />
      </td>
      <td className={`${cell} max-md:col-span-2`}>
        <div className="flex items-start justify-between gap-2 md:max-xl:flex-col md:max-xl:gap-1">
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => openLead(lead.id)}
              className="text-left font-semibold break-words underline-offset-2 hover:underline"
            >
              {lead.organizationName}
            </button>
            <p className="text-sm text-copy">
              {lead.personName ?? "No contact name"}
              {lead.doNotCall ? (
                <span className="ml-2 align-middle">
                  <DoNotCallMark />
                </span>
              ) : null}
              {lead.justcallExportedAt ? (
                <span className="ml-2 align-middle">
                  <JustCallMark exportedAt={lead.justcallExportedAt} />
                </span>
              ) : null}
            </p>
          </div>
          {/* Unit 3.26 (sales-small-fixes.md 5, "Call from any row"): below xl, where the Phone column is hidden,
              the Call icon sits beside the name on a phone's card and under it in the narrower table, so the
              table gains no column or width; from xl it is in the Phone column with the number. None for a do-not-call or
              paused lead, or one with no phone. */}
          <span className="shrink-0 empty:hidden xl:hidden">
            <CallButton lead={lead} variant="icon" />
          </span>
        </div>
        {/* Run 4, R10: the row opens the lead in the slide-over only; no "Full record" link. */}
      </td>
      <td className={`${cell} whitespace-nowrap`} data-cell="status">
        <StatusTag status={lead.status} />
      </td>
      <td className={`${cell} max-md:text-right max-md:text-sm max-md:text-copy`}>
        {lead.assignedRepName ?? <span className="text-copy">Unassigned</span>}
      </td>
      {/* Run 2 (lead-states.md 2 and 4): the derived state where the imported work tab was. */}
      <td className={`${cell} whitespace-nowrap`} data-cell="state">
        <StateTag state={obligation.state} />
      </td>
      {workColumns ? (
        <>
          {/* Run 2: the current obligation (the shared rule), never the stored cold step. */}
          <td className={`${cell} max-md:col-span-2 max-md:text-sm md:max-w-64`} data-cell="next-step">
            <span className="text-copy md:hidden">Next step: </span>
            <ObligationLine lead={lead} className="md:line-clamp-3" />
          </td>
          <td className={`${cell} max-md:text-sm md:whitespace-nowrap`} data-cell="due">
            <span className="text-copy md:hidden">Due </span>
            <ObligationDue obligation={obligation} />
          </td>
          {/* The Eastern time stays on one line; the lead's line under it may wrap, so the column stays narrow (unit 3.15). */}
          <td className={`${cell} max-md:text-right max-md:text-sm md:min-w-36`} data-cell="agreed">
            {lead.agreedTime ? (
              <TwoZoneTime
                instant={lead.agreedTime}
                zone={zone}
                variant="cell"
                withDate
                leadClassName={agreedToday ? "font-semibold" : ""}
                prefix={<span className="text-copy md:hidden">Agreed </span>}
              />
            ) : (
              <span className="text-copy">No agreed time</span>
            )}
          </td>
        </>
      ) : (
        <>
          {/* Run 2 (R02): the obligation's due time in Eastern, with how late it is (unit 3.15: Eastern only). */}
          <td className={`${cell} max-md:text-sm md:min-w-28`} data-cell="next">
            <ObligationDue obligation={obligation} className="md:whitespace-nowrap" />
            {/* Unit 3.15 (lead-time.md 4): an agreed time (callback, meeting) shows the lead's own time under the Eastern one. */}
            {obligation.dueAt && (obligation.kind === "callback" || obligation.kind === "meeting") ? (
              <span className="block text-sm text-copy" data-zone-time="lead">
                {leadHalfText(obligation.dueAt, zone, false)}
              </span>
            ) : null}
          </td>
          <td className={`${cell} max-w-56 max-xl:hidden`} data-cell="next-step">
            <ObligationLine lead={lead} className="line-clamp-2" />
          </td>
        </>
      )}
      {/* Unit 3.26 (sales-small-fixes.md 5): from xl, the Call icon beside the number already on the row. */}
      <td className={`${cell} whitespace-nowrap tabular-nums max-xl:hidden`} data-cell="phone">
        <span className="inline-flex items-center gap-2">
          {lead.doNotCall ? null : formatPhone(lead.phone)}
          <CallButton lead={lead} variant="icon" />
        </span>
      </td>
    </tr>
  );
}

function EmptyState({ onClear }: { onClear: () => void }) {
  return (
    <div className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
      <p className="text-base font-semibold">No leads match these filters</p>
      <p className="mt-1 text-sm text-copy">Clear the filters, or search for an organization, a person or a phone number.</p>
      <button type="button" onClick={onClear} className="mt-4 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
        Clear filters
      </button>
    </div>
  );
}

function BulkBar({
  leads,
  team,
  canAssign,
  canTrash,
  statusOptions,
  onDone,
  onExported,
  onInstantly,
  onDialer,
}: {
  leads: LeadSummary[];
  team: TeamMember[];
  canAssign: boolean;
  canTrash: boolean;
  statusOptions: readonly LeadStatus[];
  onDone: () => void;
  /** Shows what an Export to JustCall did (unit 2.4). */
  onExported: (result: JustCallExportResult) => void;
  /** Shows what an "Add to Instantly campaign" did (unit 2.8). */
  onInstantly: (result: InstantlyAddResult) => void;
  /** Shows what an "Add to Sales Dialer" did (unit 2.16). */
  onDialer: (result: DialerAddResult) => void;
}) {
  const toast = useToast();
  const local = useLocalChanges();
  const { trashMany } = useTrashActions();
  const exportLeads = useJustCallExport();
  const addToCampaign = useInstantlyAdd();
  const addToDialer = useDialerAdd();
  const createDialerCampaign = useDialerCreate();
  const [picking, setPicking] = useState(false);
  const [pickingDialer, setPickingDialer] = useState(false);
  const [dialing, setDialing] = useState(false);
  const [status, setStatus] = useState<LeadStatus | "">("");
  const [rep, setRep] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Unit 3.22: more than one lead needs DELETE typed in the box (`typed`), which the server checks
  // again; one lead keeps the short confirmation, and every move has Undo.
  const applyTrash = (typed = "") => {
    setBusy(true);
    startTransition(async () => {
      const done = await trashMany([...new Set(leads.map((l) => l.organizationId))], typed);
      setBusy(false);
      setConfirmTrash(false);
      if (done) onDone();
    });
  };
  const ids = leads.map((l) => l.id);
  const count = `${leads.length} ${leads.length === 1 ? "lead" : "leads"}`;

  const applyStatus = () => {
    if (!status) return;
    setBusy(true);
    startTransition(async () => {
      ids.forEach((id) => local.begin(id));
      const result = await bulkChangeStatusAction(ids, status);
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      result.data.changed.forEach(local.apply);
      const refused = result.data.refused.length;
      toast({
        message: `Moved ${result.data.changed.length} of ${count} to ${statusLabel(status)}.${refused ? ` ${refused} couldn't be changed: they belong to another rep or no longer exist.` : ""}`,
        tone: refused ? "error" : "done",
      });
      onDone();
    });
  };

  // Every approved user may export what they can see; the server leaves out
  // do-not-call and paused leads (done rules 2 and 5) and lists them as skipped.
  const applyExport = () => {
    setBusy(true);
    setExporting(true);
    startTransition(async () => {
      const result = await exportLeads(ids);
      setBusy(false);
      setExporting(false);
      if (!result.ok) return;
      onExported(result.data);
      toast({
        message: describeJustCallExport(result.data),
        tone: result.data.skipped ? "error" : "done",
      });
      onDone();
    });
  };

  // Unit 2.8: the picker runs this; the result panel lists what was added and what wasn't, and why.
  const applyCampaign = async (campaignId: string) => {
    setBusy(true);
    const result = await addToCampaign(ids, campaignId);
    setBusy(false);
    if (!result.ok) return;
    onInstantly(result.data);
    toast({ message: describeInstantlyAdd(result.data), tone: result.data.skipped ? "error" : "done" });
    onDone();
  };

  // Unit 2.16: the Sales Dialer picker runs this; the server exports first what isn't in JustCall,
  // refuses do-not-call, paused, trashed and no-phone leads, and the panel lists each with its reason.
  const applyDialer = async (campaignId: string) => {
    setBusy(true);
    setDialing(true);
    const result = await addToDialer(ids, campaignId);
    setBusy(false);
    setDialing(false);
    if (!result.ok) return;
    onDialer(result.data);
    toast({ message: describeDialerAdd(result.data), tone: result.data.skipped ? "error" : "done" });
    onDone();
  };

  // Unit 3.24: "New campaign" in the same picker: JustCall creates it, then the same add and result panel.
  const applyNewDialer = async (name: string) => {
    setBusy(true);
    setDialing(true);
    const result = await createDialerCampaign(ids, name);
    setBusy(false);
    setDialing(false);
    if (!result.ok) return;
    onDialer(result.data);
    const created = result.data.creation?.created ? `Created “${result.data.creation.name}” in JustCall. ` : "";
    toast({ message: `${created}${describeDialerAdd(result.data)}`, tone: result.data.skipped || !created ? "error" : "done" });
    onDone();
  };

  const applyRep = () => {
    if (!rep) return;
    setBusy(true);
    const repId = rep === "unassigned" ? null : rep;
    startTransition(async () => {
      ids.forEach((id) => local.begin(id));
      const result = await assignRepAction(ids, repId);
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      result.data.forEach(local.apply);
      const name = repId ? team.find((t) => t.id === repId)?.name ?? "the rep" : null;
      const done = result.data.length;
      const which = done === leads.length ? count : `${done} of ${count}`;
      const gone = leads.length - done;
      toast({
        message: `${name ? `Assigned ${which} to ${name}.` : `Unassigned ${which}.`}${gone ? ` ${gone} no longer exist.` : ""}`,
        tone: gone ? "error" : "done",
      });
      onDone();
    });
  };

  return (
    <div
      role="region"
      aria-label="Selected leads"
      // Above the dock's pills (units 2.6b and 2.14, `data-dialer-docked` on <html>; on phones too since 2.14).
      className="sticky bottom-3 z-30 mt-4 flex in-data-dialer-docked:bottom-16 animate-rise flex-col gap-2 rounded-panel bg-carbon p-3 text-sheet shadow-[0_12px_32px_rgb(18_21_49/0.3)] sm:flex-row sm:flex-wrap sm:items-center"
    >
      <p className="font-semibold sm:mr-2">{count} selected</p>
      <div className="flex min-w-0 gap-2">
        <label className="sr-only" htmlFor="bulk-status">
          New status
        </label>
        <select
          id="bulk-status"
          value={status}
          onChange={(event) => setStatus(event.target.value as LeadStatus | "")}
          className="min-h-10 min-w-0 flex-1 rounded-chip bg-sheet px-2 text-sm text-carbon"
        >
          <option value="">Change status to</option>
          {statusOptions.map((s) => (
            <option key={s} value={s}>
              {STATUS_META[s].label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!status || busy}
          onClick={applyStatus}
          className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
        >
          Change status
        </button>
      </div>
      {canAssign ? (
        <div className="flex min-w-0 gap-2">
          <label className="sr-only" htmlFor="bulk-rep">
            Rep
          </label>
          <select
            id="bulk-rep"
            value={rep}
            onChange={(event) => setRep(event.target.value)}
            className="min-h-10 min-w-0 flex-1 rounded-chip bg-sheet px-2 text-sm text-carbon"
          >
            <option value="">Assign to</option>
            <option value="unassigned">Nobody (unassign)</option>
            {team
              .filter((t) => t.status === "approved")
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={!rep || busy}
            onClick={applyRep}
            className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
          >
            Assign rep
          </button>
        </div>
      ) : null}
      {/* Unit 2.16: on phones the three "send to" buttons share rows two by two, so the bar stays
          short enough to leave the rows above it reachable; from `sm` up they sit in the bar's own row. */}
      <div className="grid grid-cols-2 gap-2 sm:contents">
        <button
          type="button"
          disabled={busy}
          onClick={applyExport}
          className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
        >
          {exporting ? `Sending ${count} to JustCall` : "Export to JustCall"}
        </button>
        {/* Unit 2.8: the server refuses leads that may not be emailed and lists them as skipped. */}
        <button
          type="button"
          disabled={busy}
          onClick={() => setPicking(true)}
          className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
        >
          Add to Instantly campaign
        </button>
        {/* Unit 2.16: JustCall's Sales Dialer campaigns (the server checks every lead again). */}
        <button
          type="button"
          disabled={busy}
          onClick={() => setPickingDialer(true)}
          className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
        >
          {dialing ? `Adding ${count} to the Sales Dialer` : "Add to Sales Dialer"}
        </button>
      </div>
      {exporting ? (
        <p className="text-sm" role="status">
          This can take a minute for many leads: JustCall limits how fast contacts can be sent.
        </p>
      ) : null}
      {picking ? <CampaignPicker what={count} onPick={applyCampaign} onClose={() => setPicking(false)} /> : null}
      {dialing ? (
        <p className="text-sm" role="status">
          This can take a minute for many leads: JustCall limits how fast they can be added.
        </p>
      ) : null}
      {pickingDialer ? (
        <DialerCampaignPicker what={count} onPick={applyDialer} onCreate={applyNewDialer} onClose={() => setPickingDialer(false)} />
      ) : null}
      {canTrash ? (
        confirmTrash && leads.length > 1 ? (
          <TypedDeleteConfirm
            title={`Move ${count} to Trash?`}
            names={[...new Map(leads.map((l) => [l.organizationId, l.organizationName])).values()]}
            detail="They can be restored from Trash."
            actionLabel={`Move ${count} to Trash`}
            busyLabel="Moving to Trash"
            cancelLabel="Keep them"
            busy={busy}
            onConfirm={applyTrash}
            onCancel={() => setConfirmTrash(false)}
          />
        ) : confirmTrash ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Confirm Move to Trash">
            <span className="text-sm">Move {count} to Trash? They can be restored from Trash.</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => applyTrash()}
              className="min-h-10 shrink-0 rounded-chip bg-sheet px-3 text-sm font-semibold text-carbon disabled:opacity-50"
            >
              {busy ? "Moving to Trash" : `Move ${count} to Trash`}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmTrash(false)}
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Keep them
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmTrash(true)}
            className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
          >
            Move to Trash
          </button>
        )
      ) : null}
      <button
        type="button"
        onClick={onDone}
        className="min-h-10 rounded-chip px-3 text-sm font-semibold underline-offset-2 hover:underline sm:ml-auto"
      >
        Clear selection
      </button>
    </div>
  );
}
