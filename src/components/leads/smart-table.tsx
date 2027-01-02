"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { selectLeadsAction } from "@/app/actions/leads";
import { useRegisterLeadSequence } from "@/components/workspace/lead-sequence";
import {
  BATCH_SIZE,
  countByReason,
  distinctOrganizations,
  leadCount,
  mergeDialer,
  mergeInstantly,
  mergeJustCall,
  notReachedText,
  parseTopCount,
  selectAllLabel,
  selectionCap,
  statusRefusalReason,
  trashRefusalReason,
  withNotReached,
  type BulkBatchRequest,
  type BulkSummary,
} from "@/lib/bulk-selection";
import { downloadLabel, EXPORT_LIMIT, leadQueryToParams, matchesQuery, type LeadQuery, type SortKey } from "@/lib/lead-query";
import type { ImportBatchOption } from "@/lib/import-types";
import type { ActionResult, LeadPage, LeadSummary, TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import type { TrashChange } from "@/lib/record-sections";
import { withoutLeftLeads } from "@/lib/selection-membership";
import { PIPELINE_ORDER, STATUS_META, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate, formatLongDate } from "@/lib/time";
import { formatUsd } from "@/lib/deal";
import { isWarmLead, obligationOf } from "@/lib/obligation";
import { ObligationDue, ObligationLine, StateTag } from "./obligation-parts";
import { leadHalfText, TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { TypedDeleteConfirm } from "@/components/trash/typed-delete-confirm";
import { useFlashKey, useLiveLeads, useLocalChanges } from "@/components/workspace/live";
import { describeSheetResult, needsSheetsConnect, SendToSheetButton, sendToSheet, sheetsConnectHref } from "@/components/sheets/send-to-sheet";
import { useGoogleConnect } from "@/components/google/use-google-connect";
import { isSheetsConnectResult, sheetsResultText } from "@/lib/google-sheets";
import { GOOGLE_POPUP_BLOCKED_MESSAGE, popupAllowed } from "@/lib/google-popup";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { describeJustCallExport, type JustCallExportResult } from "@/lib/justcall-export";
import { describeInstantlyAdd, type InstantlyAddResult } from "@/lib/instantly-campaigns";
import { bulkRequest, type BatchData } from "./bulk-request";
import { BulkProgress, BulkSummaryPanel } from "./bulk-result";
import { CallButton } from "./click-to-call";
import { FilterBar, NO_FILTERS, useQueryNavigation } from "./filter-bar";
import { CampaignPicker, InstantlyAddPanel } from "./instantly-campaign";
import { JustCallExportPanel, JustCallMark } from "./justcall-export";
import { DialerAddPanel, DialerCampaignPicker } from "./sales-dialer";
import { describeDialerAdd, type DialerAddResult } from "@/lib/sales-dialer";
import { SavedViews } from "./saved-views";
import { TagChipList } from "@/components/tags/tag-chip";
import type { TagChip } from "@/lib/tags";
import { DoNotCallMark, StatusTag } from "./status";
import { useBulkRun, type BulkRunEnd } from "./use-bulk-run";
import { useKeptSelection } from "./kept-selection";

/**
 * The lead list as a table: sortable columns, filter chips, search, saved
 * views, bulk select with a sticky action bar, and Download CSV of the
 * current filter. Rows update live. On phones each row becomes a card, so
 * nothing scrolls sideways.
 *
 * Unit 3.17 (docs/done/select-all.md): the select-all checkbox selects the
 * page; the bar then offers every lead that matches (the list's own query,
 * across pages) or the first N in the current sort, up to the export limit.
 * Every bulk action takes the whole selection and runs it in batches with
 * progress in the bar (`useBulkRun`), then says what changed and what was
 * skipped and why.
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
  /** Unit 3.4b: every tag, for the Tag filter (leave out to hide it). */
  tags?: TagChip[];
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
  deal: "Deal value",
  close: "Expected close",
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
  tags,
}: Props) {
  const { go: navigate, isPending } = useQueryNavigation(basePath);
  const toast = useToast();
  const include = useCallback(
    (lead: LeadSummary) => matchesQuery(lead, query, today) && (!warmStatuses || isWarmLead(lead, warmStatuses)),
    [query, today, warmStatuses],
  );
  const rows = useLiveLeads(page.rows, include, { addNew: false });
  // Run 4, R10: the rows as shown (filter, search, sort), for the slide-over's Previous and Next.
  useRegisterLeadSequence(rows.map((r) => r.id));
  const [resolving, setResolving] = useState(false);
  // What the last bulk run of a big selection did, for status, assign, Trash and CSV (unit 3.17).
  const [summary, setSummary] = useState<BulkSummary | null>(null);
  const bulk = useBulkRun();
  // What the last Export to JustCall from the bulk bar did (unit 2.4).
  const [exportResult, setExportResult] = useState<JustCallExportResult | null>(null);
  // What the last "Add to Instantly campaign" from the bulk bar did (unit 2.8).
  const [instantlyResult, setInstantlyResult] = useState<InstantlyAddResult | null>(null);
  // What the last "Add to Sales Dialer" from the bulk bar did (unit 2.16).
  const [dialerResult, setDialerResult] = useState<DialerAddResult | null>(null);
  const params = leadQueryToParams(query).toString();
  const exportSearch = leadQueryToParams({ ...query, page: 1 });
  // Run 2 (R01): Interested's download is its own list (warm status or warm obligation).
  if (warmStatuses) exportSearch.set("list", "interested");
  // Unit 3.17: the same string resolves "Select all N matching", so the selection is this list too.
  const exportParams = exportSearch.toString();
  // The ticked rows, and unit 3.17's "Select all N matching" or top N (resolved on the server from the list's own
  // query). Unit 8.7 (rep-workflow-fixes.md 7B): kept for this tab, per person and list, so a reload or a return to
  // the list brings them back (src/components/leads/kept-selection.ts).
  const { selected, setSelected, querySelection, setQuerySelection } = useKeptSelection(`ppcrm:selection:${userId}:${basePath}`, exportParams);
  // Unit 8.7 (7C): a lead that leaves the list on screen (the server's page still has it, the live rows don't: an
  // outcome took it out of the filter, it went to another rep) leaves the selection too, whether ticked or selected
  // across pages (src/lib/selection-membership.ts).
  const leftLeads = useMemo(() => {
    const shown = new Set(rows.map((r) => r.id));
    return page.rows.filter((r) => !shown.has(r.id)).map((r) => [r.id, r.organizationName] as const);
  }, [rows, page.rows]);
  useEffect(() => {
    if (leftLeads.length === 0) return;
    const left = new Map(leftLeads);
    if (querySelection) {
      const pruned = withoutLeftLeads(querySelection, left);
      if (pruned !== querySelection) setQuerySelection(pruned);
    }
    if ([...selected].some((id) => left.has(id))) setSelected(new Set([...selected].filter((id) => !left.has(id))));
  }, [leftLeads, querySelection, selected, setQuerySelection, setSelected]);
  // The selection across pages belongs to the filters and sort it was made from (not the page).
  const activeQuery = querySelection && querySelection.key === exportParams ? querySelection : null;
  const inQuery = useMemo(() => new Set(activeQuery?.leadIds ?? []), [activeQuery]);
  const isSelected = (id: string) => (activeQuery ? inQuery.has(id) : selected.has(id));
  const visibleSelected = rows.filter((r) => isSelected(r.id));
  const allSelected = rows.length > 0 && visibleSelected.length === rows.length;
  const lastPage = Math.max(1, Math.ceil(page.total / page.pageSize));

  // Another filter or sort is another list: a selection made from the old one is dropped.
  const go = (next: LeadQuery) => {
    if (leadQueryToParams({ ...next, page: 1 }).toString() !== leadQueryToParams({ ...query, page: 1 }).toString()) {
      setQuerySelection(null);
      setSelected(new Set());
    }
    navigate(next);
  };

  const sortBy = (key: SortKey) => {
    const dir = query.sort === key && query.dir === "asc" ? "desc" : "asc";
    go({ ...query, sort: key, dir, page: 1 });
  };

  const clearSelection = () => {
    setQuerySelection(null);
    setSelected(new Set());
  };

  // The select-all checkbox selects the page (done rule select-all.md 1); the bar then offers the rest.
  const togglePage = () => {
    setQuerySelection(null);
    setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)));
  };

  // Unticking a row of a selection across pages leaves the page's ticked rows (as mail apps do).
  const selectRow = (leadId: string, on: boolean) => {
    if (activeQuery) {
      const next = new Set(rows.filter((r) => inQuery.has(r.id)).map((r) => r.id));
      if (on) next.add(leadId);
      else next.delete(leadId);
      setQuerySelection(null);
      setSelected(next);
      return;
    }
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(leadId);
      else next.delete(leadId);
      return next;
    });
  };

  const resolve = async (top: number | null) => {
    const key = exportParams;
    setResolving(true);
    const result = await selectLeadsAction(key, top);
    setResolving(false);
    if (!result.ok) {
      toast({ message: result.error, tone: "error" });
      return;
    }
    if (result.data.leadIds.length === 0) {
      toast({ message: "No leads match these filters any more.", tone: "error" });
      return;
    }
    setQuerySelection({ ...result.data, key, mode: top === null ? "all" : "top", requested: top ?? result.data.leadIds.length });
  };

  const selection: BulkSelection = activeQuery
    ? {
        kind: activeQuery.mode,
        leadIds: activeQuery.leadIds,
        organizationIds: activeQuery.organizationIds,
        organizationCount: activeQuery.organizationCount,
        names: activeQuery.firstNames,
        matching: activeQuery.matching,
      }
    : (() => {
        const orgs = new Map(visibleSelected.map((l) => [l.organizationId, l.organizationName]));
        return {
          kind: "page" as const,
          leadIds: visibleSelected.map((l) => l.id),
          organizationIds: visibleSelected.map((l) => l.organizationId),
          organizationCount: orgs.size,
          names: [...orgs.values()],
          matching: page.total,
        };
      })();

  return (
    <div className="group">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <FilterBar
          query={query}
          onChange={go}
          team={team}
          statusOptions={statusOptions}
          batches={batches}
          tags={tags}
          dealFilter={!workColumns}
        />
        <div className="mt-0 flex flex-wrap items-center gap-2 sm:mt-5">
          <SavedViews userId={userId} basePath={basePath} params={params} />
          <a
            href={`/api/leads/export${exportParams ? `?${exportParams}` : ""}`}
            download
            data-download-csv
            data-tour="list-download"
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-left text-sm font-semibold text-sheet"
          >
            {downloadLabel(page.downloadable)}
          </a>
          {/* Unit 6.5: the same export as a new Google Sheet in the person's Drive. */}
          <SendToSheetButton kind="leads" params={exportParams} />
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

      {summary ? <BulkSummaryPanel summary={summary} onClose={() => setSummary(null)} /> : null}
      {exportResult ? <JustCallExportPanel result={exportResult} onClose={() => setExportResult(null)} /> : null}
      {instantlyResult ? <InstantlyAddPanel result={instantlyResult} onClose={() => setInstantlyResult(null)} /> : null}
      {dialerResult ? <DialerAddPanel result={dialerResult} onClose={() => setDialerResult(null)} /> : null}

      {/* Unit 3.32: from md the table scrolls sideways inside this box, with the Organization column pinned, whenever it
          is wider than the box (the Interested table below 1280 px, or a very long word), so the page itself never does. */}
      <div className={`mt-3 transition-opacity md:overflow-x-auto ${isPending ? "opacity-60" : ""}`} aria-busy={isPending} data-tour="list-rows">
        {rows.length === 0 ? (
          <EmptyState onClear={() => go({ ...query, ...NO_FILTERS, page: 1 })} />
        ) : (
          <>
            {/* Unit 3.17: phones have no header row, so the page's select-all sits above the cards. */}
            <label className="mb-2 flex min-h-10 w-fit items-center gap-2 rounded-chip px-3 text-sm font-semibold md:hidden">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={togglePage}
                data-select-page-phone
                className="size-4 accent-carbon"
              />
              Select all on this page
            </label>
            <table className="w-full border-separate border-spacing-0 text-[0.9375rem] max-md:block">
              <caption className="sr-only">Leads, sorted by {SORT_LABELS[query.sort].toLowerCase()}</caption>
              <thead className="max-md:hidden">
                <tr className="text-left text-sm text-copy">
                  <th scope="col" className="w-10 border-b border-ruling py-2 pl-3">
                    <input
                      type="checkbox"
                      aria-label="Select all leads on this page"
                      checked={allSelected}
                      onChange={togglePage}
                      className="size-4 accent-carbon"
                    />
                  </th>
                  {workColumns ? (
                    <>
                      <SortHeader sortKey="organization" query={query} onSort={sortBy} className={PINNED_HEADER} />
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
                          className={col.key === "organization" ? PINNED_HEADER : ""}
                        />
                      ))}
                      <th scope="col" className="border-b border-ruling px-2 py-2 font-normal max-xl:hidden">
                        Next step
                      </th>
                      {/* Unit 4.1: the deal, on wide windows only (the table has no column choices). From 2xl, not xl:
                          at 1280-1440 px the two extra columns pushed the table past the page's width. */}
                      <SortHeader sortKey="deal" query={query} onSort={sortBy} className="max-2xl:hidden" />
                      <SortHeader sortKey="close" query={query} onSort={sortBy} className="max-2xl:hidden" />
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
                    selected={isSelected(lead.id)}
                    onSelect={(on) => selectRow(lead.id, on)}
                  />
                ))}
              </tbody>
            </table>
          </>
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

      {selection.leadIds.length > 0 || bulk.progress ? (
        <BulkBar
          selection={selection}
          matching={page.total}
          sortParams={leadQueryToParams({ sort: query.sort, dir: query.dir }).toString()}
          resolving={resolving}
          onSelectAll={() => void resolve(null)}
          onSelectTop={(n) => void resolve(n)}
          team={team}
          canAssign={canAssign}
          canTrash={canBulkTrash}
          statusOptions={PIPELINE_ORDER}
          bulk={bulk}
          onDone={clearSelection}
          onSummary={setSummary}
          onExported={setExportResult}
          onInstantly={setInstantlyResult}
          onDialer={setDialerResult}
        />
      ) : null}
    </div>
  );
}

/** Unit 3.32: the Organization header stays in view when the table scrolls inside its box (the rows' cell does too). */
const PINNED_HEADER = "md:sticky md:left-0 md:z-1 md:bg-pad";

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
      <td className={`${cell} max-md:col-span-2 md:sticky md:left-0 md:z-1 md:bg-inherit`}>
        <div className="flex items-start justify-between gap-2 md:max-xl:flex-col md:max-xl:gap-1">
          <div className="min-w-0">
            {/* Unit 3.32: wrap-anywhere (not break-words), so a name with no spaces can't widen the card or the row. */}
            <button
              type="button"
              onClick={() => openLead(lead.id)}
              // Unit 8.7: closing the slide-over puts the focus back here (src/components/workspace/return-focus.ts).
              data-lead-open
              className="text-left font-semibold wrap-anywhere underline-offset-2 hover:underline"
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
            {/* Unit 3.4b (duplicates.md 6): the lead's tags as chips. */}
            <TagChipList tags={lead.tags} className="mt-1" />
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
        {/* Unit 3.32: on a phone's card the tag truncates rather than run under a long rep name beside it. */}
        <StatusTag status={lead.status} className="max-md:max-w-full" />
      </td>
      {/* Unit 3.32: a display name with no spaces wraps instead of widening the row; on a phone's card it wraps within
          8rem, so the Status beside it keeps its room. */}
      <td className={`${cell} wrap-anywhere max-md:max-w-32 max-md:text-right max-md:text-sm max-md:text-copy md:min-w-24`}>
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
          {/* Unit 3.32: from md the time and how late it is sit on two lines, each unbroken, so the column stays narrow. */}
          <td className={`${cell} max-md:text-sm`} data-cell="due">
            <span className="text-copy md:hidden">Due </span>
            <ObligationDue obligation={obligation} className="md:*:block md:*:whitespace-nowrap" />
          </td>
          {/* The lead's line under the Eastern time may wrap, so the column stays narrow (unit 3.15); unit 3.32: below 2xl
              the Eastern time may wrap too (date, then time), so the table fits its box at 1280-1535 px. */}
          <td className={`${cell} max-md:text-right max-md:text-sm md:min-w-28 2xl:min-w-36`} data-cell="agreed">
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
            {/* Unit 3.32: below 2xl the time and how late it is sit on two lines (each unbroken), so the table fits its box
                from 768 px; from 2xl one line as before. */}
            <ObligationDue obligation={obligation} className="md:*:whitespace-nowrap md:max-2xl:*:block 2xl:whitespace-nowrap" />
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
          {/* Unit 4.1: the deal's value and expected close date (a calendar date, no time). */}
          <td className={`${cell} whitespace-nowrap tabular-nums max-2xl:hidden`} data-cell="deal-value">
            {typeof lead.dealValueCents === "number" ? formatUsd(lead.dealValueCents) : <NoneDash />}
          </td>
          <td className={`${cell} whitespace-nowrap tabular-nums max-2xl:hidden`} data-cell="expected-close">
            {lead.expectedCloseDate ? formatLongDate(lead.expectedCloseDate) : <NoneDash />}
          </td>
        </>
      )}
      {/* Unit 3.26 (sales-small-fixes.md 5): from xl, the Call icon beside the number already on the row
          (under it when the table is tight, around 1280 px, so the list never scrolls sideways). */}
      <td className={`${cell} whitespace-nowrap tabular-nums max-xl:hidden`} data-cell="phone">
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          {lead.doNotCall ? null : formatPhone(lead.phone)}
          <CallButton lead={lead} variant="icon" />
        </span>
      </td>
    </tr>
  );
}

/** An empty deal cell: a dash on screen, "None" for screen readers. */
function NoneDash() {
  return (
    <span className="text-copy">
      <span aria-hidden="true">—</span>
      <span className="sr-only">None</span>
    </span>
  );
}

function EmptyState({ onClear }: { onClear: () => void }) {
  return (
    // Unit 8.7: takes the focus when the slide-over closes on a list that has just emptied (return-focus.ts).
    <div data-lead-list-empty tabIndex={-1} className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
      <p className="text-base font-semibold">No leads match these filters</p>
      <p className="mt-1 text-sm text-copy">Clear the filters, or search for an organization, a person or a phone number.</p>
      <button type="button" onClick={onClear} className="mt-4 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
        Clear filters
      </button>
    </div>
  );
}

/**
 * What the bulk bar works on (unit 3.17): the ticked rows of this page, or a
 * selection across pages ("all matching", the top N) resolved on the server.
 */
interface BulkSelection {
  kind: "page" | "all" | "top";
  leadIds: string[];
  /** Each lead's organization, in the order of `leadIds`. */
  organizationIds: string[];
  organizationCount: number;
  /** Organization names for the typed DELETE box: every one for a page, the first three across pages. */
  names: string[];
  /** How many leads the filter matched (when the selection across pages was made). */
  matching: number;
}

/** "In Trash, or …" → "in Trash, or …", for the middle of a sentence. */
function lowerFirst(text: string): string {
  return text ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}

function BulkBar({
  selection,
  matching,
  sortParams,
  resolving,
  onSelectAll,
  onSelectTop,
  team,
  canAssign,
  canTrash,
  statusOptions,
  bulk,
  onDone,
  onSummary,
  onExported,
  onInstantly,
  onDialer,
}: {
  selection: BulkSelection;
  /** How many leads the list's filter matches now (the "Select all N matching" offer). */
  matching: number;
  /** The list's sort as a query string, for Download CSV of the selection. */
  sortParams: string;
  resolving: boolean;
  onSelectAll: () => void;
  onSelectTop: (count: number) => void;
  team: TeamMember[];
  canAssign: boolean;
  canTrash: boolean;
  statusOptions: readonly LeadStatus[];
  bulk: ReturnType<typeof useBulkRun>;
  onDone: () => void;
  /** Shows what a big Change status, Assign, Move to Trash or Download CSV did (unit 3.17). */
  onSummary: (summary: BulkSummary | null) => void;
  /** Shows what an Export to JustCall did (unit 2.4). */
  onExported: (result: JustCallExportResult) => void;
  /** Shows what an "Add to Instantly campaign" did (unit 2.8). */
  onInstantly: (result: InstantlyAddResult) => void;
  /** Shows what an "Add to Sales Dialer" did (unit 2.16). */
  onDialer: (result: DialerAddResult) => void;
}) {
  const toast = useToast();
  const local = useLocalChanges();
  const router = useRouter();
  const google = useGoogleConnect();
  const [picking, setPicking] = useState(false);
  const [pickingDialer, setPickingDialer] = useState(false);
  const [status, setStatus] = useState<LeadStatus | "">("");
  const [rep, setRep] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [topText, setTopText] = useState("");
  const { run, progress } = bulk;
  const running = progress !== null;
  const locked = busy || running || resolving;

  /**
   * One provider batch (JustCall, Instantly, Sales Dialer): the rows show they're changing, the
   * changed leads apply at once, and a refusal of the whole batch is said in a toast.
   */
  const provider = async <Q extends Extract<BulkBatchRequest, { action: "justcall" | "instantly" | "dialer" | "dialer_create" }>>(
    batch: string[],
    request: Q,
  ): Promise<ActionResult<BatchData[Q["action"]]>> => {
    batch.forEach((id) => local.begin(id));
    const result = await bulkRequest(request);
    if (!result.ok) {
      toast({ message: result.error, tone: "error" });
      return result;
    }
    (result.data as { leads: LeadSummary[] }).leads.forEach(local.apply);
    return result;
  };

  /** After a run: the page's server-rendered parts (counts, pages) catch up once. */
  const finish = () => {
    setBusy(false);
    router.refresh();
  };

  const ids = selection.leadIds;
  const total = ids.length;
  const count = leadCount(total);
  const across = selection.kind !== "page";
  const cap = selectionCap(matching);
  const topCount = parseTopCount(topText, cap);
  const fewerThanAll = !(selection.kind === "all" && total >= cap);
  const modeNote =
    selection.kind === "all"
      ? total < selection.matching
        ? ` (the first ${total.toLocaleString("en-US")} of ${selection.matching.toLocaleString("en-US")} matching)`
        : " (all matching)"
      : selection.kind === "top"
        ? " (the first in this order)"
        : "";

  /** A run's not-reached leads as a reason line, and the toast tone. */
  const notReachedReason = (end: BulkRunEnd, of: number) =>
    end.stoppedBy && of - end.reached > 0 ? [{ reason: `Not reached: ${end.stoppedBy}`, count: of - end.reached }] : [];

  // Unit 3.22: more than one lead needs DELETE typed in the box (`typed`), which the server checks
  // again; one lead keeps the short confirmation, and every move has Undo. Unit 3.17: the
  // organizations go in batches; one Undo puts every one of them back.
  const applyTrash = async (typed = "") => {
    const organizationIds = distinctOrganizations(selection.organizationIds);
    setBusy(true);
    const trashed: TrashChange[] = [];
    const refused: { organizationId: string; reason: string }[] = [];
    let firstError = null as string | null;
    const end = await run("Moving to Trash", organizationIds, BATCH_SIZE.trash, async (batch) => {
      const result = await bulkRequest({ action: "trash", organizationIds: batch, confirmation: typed });
      if (!result.ok) {
        firstError ??= result.error;
        return { stop: result.error, reached: false };
      }
      local.trash(result.data.trashed.flatMap((t) => t.leadIds));
      trashed.push(...result.data.trashed);
      refused.push(...result.data.refused);
      return null;
    });
    finish();
    setConfirmTrash(false);
    if (!trashed.length && firstError) {
      toast({ message: firstError, tone: "error" });
      return;
    }
    const orgs = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "organization" : "organizations"}`;
    const reasons = [
      ...countByReason(refused, (r) => trashRefusalReason(r.reason)),
      ...notReachedReason(end, organizationIds.length),
    ];
    const skipped = organizationIds.length - trashed.length;
    const message = `Moved ${orgs(trashed.length)} to Trash.${skipped ? ` ${orgs(skipped)} weren't moved.` : ""}`;
    const undoIds = trashed.map((t) => t.organizationId);
    toast({
      message: skipped && reasons.length === 1 ? `${message} ${reasons[0].reason}${/[.!?]$/.test(reasons[0].reason) ? "" : "."}` : message,
      tone: skipped ? "error" : undefined,
      action: undoIds.length
        ? {
            label: "Undo",
            run: () => {
              void (async () => {
                let restored = 0;
                let failed = null as string | null;
                const back = await run("Restoring from Trash", undoIds, BATCH_SIZE.trash, async (batch) => {
                  const result = await bulkRequest({ action: "restore", organizationIds: batch });
                  if (!result.ok) {
                    failed = result.error;
                    return { stop: result.error, reached: false };
                  }
                  result.data.restored.forEach((r) => r.leads.forEach(local.apply));
                  restored += result.data.restored.length;
                  return null;
                });
                router.refresh();
                toast({
                  message: `${orgs(restored)} back from Trash.${back.stoppedBy ? ` ${orgs(undoIds.length - restored)} weren't restored: ${failed ?? back.stoppedBy}` : ""}`,
                  tone: back.stoppedBy ? "error" : "done",
                });
              })();
            },
          }
        : undefined,
    });
    if (across || reasons.length) onSummary({ action: "Move to Trash", message, reasons, tone: skipped ? "error" : "done" });
    onDone();
  };

  // Unit 3.7e (done rule follow-up.md 1a): each lead's change is the person's log of the outcome,
  // through the one status path (`bulkChangeLeadStatus` → `changeStatusAs`), batch by batch.
  const applyStatus = async () => {
    if (!status) return;
    const to = status;
    setBusy(true);
    let changed = 0;
    const refused: { leadId: string; reason: string }[] = [];
    let firstError = null as string | null;
    const end = await run(`Changing status to ${statusLabel(to)}`, ids, BATCH_SIZE.crm, async (batch) => {
      batch.forEach((id) => local.begin(id));
      const result = await bulkRequest({ action: "status", leadIds: batch, toStatus: to });
      if (!result.ok) {
        firstError ??= result.error;
        return { stop: result.error, reached: false };
      }
      result.data.changed.forEach(local.apply);
      changed += result.data.changed.length;
      refused.push(...result.data.refused);
      return null;
    });
    finish();
    if (!changed && !refused.length && firstError) {
      toast({ message: firstError, tone: "error" });
      return;
    }
    const refusedReasons = countByReason(refused, (r) => statusRefusalReason(r.reason));
    const reasons = [...refusedReasons, ...notReachedReason(end, total)];
    const skipped = total - changed;
    const unreached = end.stoppedBy ? total - end.reached : 0;
    const message = [
      `Moved ${changed.toLocaleString("en-US")} of ${count} to ${statusLabel(to)}.`,
      refused.length
        ? `${refused.length.toLocaleString("en-US")} couldn't be changed${refusedReasons.length === 1 ? `: ${lowerFirst(refusedReasons[0].reason)}` : ""}.`
        : "",
      unreached > 0 && end.stoppedBy ? notReachedText(unreached, end.stoppedBy) : "",
    ]
      .filter(Boolean)
      .join(" ");
    toast({ message, tone: skipped ? "error" : "done" });
    if (across || reasons.length > 1) onSummary({ action: "Change status", message, reasons, tone: skipped ? "error" : "done" });
    onDone();
  };

  const applyRep = async () => {
    if (!rep) return;
    const repId = rep === "unassigned" ? null : rep;
    setBusy(true);
    let done = 0;
    let firstError = null as string | null;
    const end = await run(repId ? "Assigning" : "Unassigning", ids, BATCH_SIZE.crm, async (batch) => {
      batch.forEach((id) => local.begin(id));
      const result = await bulkRequest({ action: "assign", leadIds: batch, repId });
      if (!result.ok) {
        firstError ??= result.error;
        return { stop: result.error, reached: false };
      }
      result.data.forEach(local.apply);
      done += result.data.length;
      return null;
    });
    finish();
    if (!done && firstError) {
      toast({ message: firstError, tone: "error" });
      return;
    }
    const name = repId ? team.find((t) => t.id === repId)?.name ?? "the rep" : null;
    const which = done === total ? count : `${done.toLocaleString("en-US")} of ${count}`;
    const gone = Math.max(0, end.reached - done);
    const reasons = [
      ...(gone ? [{ reason: "In Trash, or no longer in the CRM", count: gone }] : []),
      ...notReachedReason(end, total),
    ];
    const unreached = end.stoppedBy ? total - end.reached : 0;
    const message = [
      name ? `Assigned ${which} to ${name}.` : `Unassigned ${which}.`,
      gone ? `${gone.toLocaleString("en-US")} no longer exist.` : "",
      unreached > 0 && end.stoppedBy ? notReachedText(unreached, end.stoppedBy) : "",
    ]
      .filter(Boolean)
      .join(" ");
    toast({ message, tone: done < total ? "error" : "done" });
    if (across || reasons.length > 1) onSummary({ action: "Assign", message, reasons, tone: done < total ? "error" : "done" });
    onDone();
  };

  // Every approved user may export what they can see; the server leaves out
  // do-not-call and paused leads (done rules 2 and 5) and lists them as skipped.
  // Unit 3.17: in batches below JustCall's 200 per request; a batch that stops (rate limit, key) ends the run.
  const applyExport = async () => {
    setBusy(true);
    let merged = null as JustCallExportResult | null;
    const end = await run("Sending to JustCall", ids, BATCH_SIZE.provider, async (batch) => {
      const result = await provider(batch, { action: "justcall", leadIds: batch });
      if (!result.ok) return { stop: result.error, reached: false };
      merged = mergeJustCall(merged, result.data);
      return result.data.stopped ? { stop: result.data.stopped, reached: true } : null;
    });
    finish();
    if (!merged) return;
    const final = withNotReached<JustCallExportResult>(merged, total - end.reached, end.stoppedBy ?? "");
    onExported(final);
    toast({ message: describeJustCallExport(final), tone: final.skipped ? "error" : "done" });
    onDone();
  };

  // Unit 2.8: the picker runs this; the result panel lists what was added and what wasn't, and why.
  // Unit 3.17: the picker closes at once and the batches run with progress in the bar.
  const applyCampaign = async (campaignId: string) => {
    void runCampaign(campaignId);
  };
  const runCampaign = async (campaignId: string) => {
    setBusy(true);
    let merged = null as InstantlyAddResult | null;
    const end = await run("Adding to Instantly", ids, BATCH_SIZE.provider, async (batch) => {
      const result = await provider(batch, { action: "instantly", leadIds: batch, campaignId });
      if (!result.ok) return { stop: result.error, reached: false };
      merged = mergeInstantly(merged, result.data);
      return result.data.stopped ? { stop: result.data.stopped, reached: true } : null;
    });
    finish();
    if (!merged) return;
    const final = withNotReached<InstantlyAddResult>(merged, total - end.reached, end.stoppedBy ?? "");
    onInstantly(final);
    toast({ message: describeInstantlyAdd(final), tone: final.skipped ? "error" : "done" });
    onDone();
  };

  // Unit 2.16: the Sales Dialer picker runs this; the server exports first what isn't in JustCall,
  // refuses do-not-call, paused, trashed and no-phone leads, and the panel lists each with its reason.
  const applyDialer = async (campaignId: string) => {
    void runDialer(campaignId);
  };
  const runDialer = async (campaignId: string) => {
    setBusy(true);
    let merged = null as DialerAddResult | null;
    const end = await run("Adding to the Sales Dialer", ids, BATCH_SIZE.provider, async (batch) => {
      const result = await provider(batch, { action: "dialer", leadIds: batch, campaignId });
      if (!result.ok) return { stop: result.error, reached: false };
      merged = mergeDialer(merged, result.data);
      return result.data.stopped ? { stop: result.data.stopped, reached: true } : null;
    });
    finish();
    if (!merged) return;
    const final = withNotReached<DialerAddResult>(merged, total - end.reached, end.stoppedBy ?? "");
    onDialer(final);
    toast({ message: describeDialerAdd(final), tone: final.skipped ? "error" : "done" });
    onDone();
  };

  // Unit 3.24: "New campaign" in the same picker: JustCall creates it, then the same add and result panel.
  // Unit 3.17: the first batch that has a lead JustCall may take creates it; the rest are added to it.
  const applyNewDialer = async (name: string) => {
    void runNewDialer(name);
  };
  const runNewDialer = async (name: string) => {
    setBusy(true);
    let merged = null as DialerAddResult | null;
    let campaignId = "";
    const end = await run("Adding to the new campaign", ids, BATCH_SIZE.provider, async (batch) => {
      const result = campaignId
        ? await provider(batch, { action: "dialer", leadIds: batch, campaignId })
        : await provider(batch, { action: "dialer_create", leadIds: batch, name });
      if (!result.ok) return { stop: result.error, reached: false };
      const createdNow = !campaignId && Boolean(result.data.creation?.created && result.data.campaignId);
      merged = mergeDialer(merged, result.data);
      if (createdNow) {
        campaignId = result.data.campaignId;
        // An earlier batch's "none of these can be added" no longer stands.
        merged = { ...merged, stopped: result.data.stopped };
      } else if (!campaignId) {
        // Not created: a batch with nothing JustCall may take tries again with the next batch;
        // any other reason (the name is taken, JustCall refused) ends the run.
        if (result.data.items.some((i) => i.reason === "not_sent")) {
          return { stop: result.data.stopped ?? "No campaign was created.", reached: true };
        }
        return null;
      }
      return result.data.stopped ? { stop: result.data.stopped, reached: true } : null;
    });
    finish();
    if (!merged) return;
    const final = withNotReached<DialerAddResult>(merged, total - end.reached, end.stoppedBy ?? "");
    onDialer(final);
    const created = final.creation?.created ? `Created “${final.creation.name}” in JustCall. ` : "";
    toast({ message: `${created}${describeDialerAdd(final)}`, tone: final.skipped || !created ? "error" : "done" });
    onDone();
  };

  // Unit 3.17: Download CSV of the selection, every page of it (up to the export limit). One
  // read-only request; do-not-call leads are left out as always and the result says how many.
  const applyCsv = async () => {
    setBusy(true);
    try {
      const response = await fetch(`/api/leads/export${sortParams ? `?${sortParams}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        toast({ message: body?.error ?? "The download didn't start. Check your connection and try again.", tone: "error" });
        return;
      }
      const blob = await response.blob();
      const rowsIn = Number(response.headers.get("X-Row-Count") ?? "0");
      const dnc = Number(response.headers.get("X-Left-Out-Do-Not-Call") ?? "0");
      const gone = Number(response.headers.get("X-Left-Out-Not-Found") ?? "0");
      const filename = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "properlypr-organizations.csv";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      const reasons = [
        ...(dnc ? [{ reason: "Do not call: left out of every download", count: dnc }] : []),
        ...(gone ? [{ reason: "In Trash, or no longer yours to see", count: gone }] : []),
      ];
      const message = `Downloaded ${rowsIn.toLocaleString("en-US")} of ${count} as a CSV.${dnc + gone ? ` Skipped ${(dnc + gone).toLocaleString("en-US")}.` : ""}`;
      toast({ message, tone: dnc + gone ? "error" : "done" });
      if (across || reasons.length) onSummary({ action: "Download CSV", message, reasons, tone: dnc + gone ? "error" : "done" });
    } catch {
      toast({ message: "The download didn't start. Check your connection and try again.", tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  // Unit 6.5: the selection as a new Google Sheet in the person's Drive (the same rows as Download CSV).
  const applySheet = async () => {
    setBusy(true);
    try {
      const outcome = await sendToSheet("leads", sortParams, ids);
      if (!outcome.ok && needsSheetsConnect(outcome.code) && popupAllowed(window)) {
        // Unit 3.36: connect in a popup; once connected, the same selection is sent.
        const href = sheetsConnectHref();
        const started = google.start({
          href,
          service: "sheets",
          kind: "person",
          onResult: (found) => {
            if (found === "connected") void applySheet();
            else if (isSheetsConnectResult(found)) toast({ message: sheetsResultText("person", found), tone: "error" });
          },
        });
        if (started === "blocked") {
          toast({
            message: `${GOOGLE_POPUP_BLOCKED_MESSAGE} Allow pop-ups for this site and send again, or connect in this tab.`,
            tone: "error",
            action: { label: "Connect in this tab", run: () => window.location.assign(href) },
          });
        }
        return;
      }
      if (!outcome.ok) {
        const toSettings = outcome.code === "not_connected" || outcome.code === "reconnect";
        toast({
          message: outcome.error,
          tone: "error",
          ...(toSettings ? { action: { label: "Open Settings", run: () => router.push("/settings#google-sheets") } } : {}),
        });
        return;
      }
      const { data } = outcome;
      const skipped = data.leftOutDoNotCall + data.leftOutNotFound;
      const message = describeSheetResult(data);
      toast({ message, tone: skipped ? "error" : "done", action: { label: "Open the Sheet", run: () => window.open(data.url, "_blank", "noopener") } });
      const reasons = [
        ...(data.leftOutDoNotCall ? [{ reason: "Do not call: left out of every export", count: data.leftOutDoNotCall }] : []),
        ...(data.leftOutNotFound ? [{ reason: "In Trash, or no longer yours to see", count: data.leftOutNotFound }] : []),
      ];
      if (across || reasons.length) onSummary({ action: "Send to Google Sheet", message, reasons, tone: skipped ? "error" : "done" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="region"
      aria-label="Selected leads"
      // Above the dock's pills (units 2.6b and 2.14, `data-dialer-docked` on <html>; on phones too since 2.14).
      className="sticky bottom-3 z-30 mt-4 flex in-data-dialer-docked:bottom-16 animate-rise flex-col gap-2 rounded-panel bg-carbon p-3 text-sheet shadow-[0_12px_32px_rgb(18_21_49/0.3)] sm:flex-row sm:flex-wrap sm:items-center"
    >
      {/* Unit 3.17 (done rule select-all.md 1): the count, Select all N matching, the top N, Clear. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 sm:basis-full" data-select-bar>
        <p className="min-w-0 font-semibold wrap-break-word" aria-live="polite" data-selected-count={total}>
          {total > 0 ? `${count} selected${modeNote}` : "Nothing selected"}
        </p>
        {/* Beside the count on phones; at the end of the row from `sm` up. */}
        {!running ? (
          <button
            type="button"
            onClick={onDone}
            disabled={busy}
            className="ml-auto min-h-10 shrink-0 rounded-chip px-3 text-sm font-semibold underline-offset-2 hover:underline disabled:opacity-50 sm:order-last"
          >
            Clear selection
          </button>
        ) : null}
        {!running && total > 0 && matching > total && fewerThanAll ? (
          <button
            type="button"
            disabled={locked}
            onClick={onSelectAll}
            data-select-all-matching
            className="min-h-10 shrink-0 rounded-chip bg-sheet px-3 text-sm font-semibold text-carbon disabled:opacity-50"
          >
            {resolving ? "Selecting…" : selectAllLabel(matching)}
          </button>
        ) : null}
        {!running && total > 0 && matching > 1 ? (
          <form
            className="flex min-w-0 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (topCount !== null && !locked) onSelectTop(topCount);
            }}
          >
            <label htmlFor="bulk-top" className="text-sm">
              Select the first
            </label>
            <input
              id="bulk-top"
              type="number"
              inputMode="numeric"
              min={1}
              max={cap}
              step={1}
              value={topText}
              onChange={(event) => setTopText(event.target.value)}
              placeholder={`up to ${cap.toLocaleString("en-US")}`}
              aria-describedby="bulk-top-hint"
              data-select-top
              className="min-h-10 w-28 min-w-0 rounded-chip bg-sheet px-2 text-base text-carbon sm:w-32 sm:text-sm"
            />
            <span id="bulk-top-hint" className="sr-only">
              From the top of the current sort, up to {cap.toLocaleString("en-US")}
            </span>
            <button
              type="submit"
              disabled={topCount === null || locked}
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Select
            </button>
          </form>
        ) : null}
      </div>
      {progress ? (
        <BulkProgress
          label={progress.label}
          done={progress.done}
          total={progress.total}
          stopping={progress.stopping}
          onStop={bulk.stop}
        />
      ) : null}
      {!running && total > 0 ? (
        <>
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
              disabled={!status || locked}
              onClick={() => void applyStatus()}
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
                disabled={!rep || locked}
                onClick={() => void applyRep()}
                className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
              >
                Assign rep
              </button>
            </div>
          ) : null}
          {/* Unit 2.16: on phones the "send to" buttons share rows two by two, so the bar stays
              short enough to leave the rows above it reachable; from `sm` up they sit in the bar's own row. */}
          <div className="grid grid-cols-2 gap-2 sm:contents">
            <button
              type="button"
              disabled={locked}
              onClick={() => void applyExport()}
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Export to JustCall
            </button>
            {/* Unit 2.8: the server refuses leads that may not be emailed and lists them as skipped. */}
            <button
              type="button"
              disabled={locked}
              onClick={() => setPicking(true)}
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Add to Instantly campaign
            </button>
            {/* Unit 2.16: JustCall's Sales Dialer campaigns (the server checks every lead again). */}
            <button
              type="button"
              disabled={locked}
              onClick={() => setPickingDialer(true)}
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Add to Sales Dialer
            </button>
            {/* Unit 3.17: the selection as a CSV, every page of it (do-not-call leads left out). */}
            <button
              type="button"
              disabled={locked}
              onClick={() => void applyCsv()}
              data-bulk-csv
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Download CSV
            </button>
            {/* Unit 6.5: the selection as a new Google Sheet (do-not-call leads left out, like the CSV). */}
            <button
              type="button"
              disabled={locked}
              onClick={() => void applySheet()}
              data-bulk-sheet
              className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
            >
              Send to Google Sheet
            </button>
          </div>
          {canTrash ? (
            confirmTrash && total > 1 ? (
              <TypedDeleteConfirm
                title={`Move ${count} to Trash?`}
                names={selection.names}
                total={selection.organizationCount}
                detail="They can be restored from Trash."
                actionLabel={`Move ${count} to Trash`}
                busyLabel="Moving to Trash"
                cancelLabel="Keep them"
                busy={busy}
                onConfirm={(typed) => void applyTrash(typed)}
                onCancel={() => setConfirmTrash(false)}
              />
            ) : confirmTrash ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Confirm Move to Trash">
                <span className="text-sm">Move {count} to Trash? They can be restored from Trash.</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void applyTrash()}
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
                disabled={locked}
                onClick={() => setConfirmTrash(true)}
                className="min-h-10 shrink-0 rounded-chip border border-sheet/40 px-3 text-sm font-semibold disabled:opacity-50"
              >
                Move to Trash
              </button>
            )
          ) : null}
        </>
      ) : null}
      {picking ? <CampaignPicker what={count} onPick={applyCampaign} onClose={() => setPicking(false)} /> : null}
      {pickingDialer ? (
        <DialerCampaignPicker what={count} onPick={applyDialer} onCreate={applyNewDialer} onClose={() => setPickingDialer(false)} />
      ) : null}
    </div>
  );
}
