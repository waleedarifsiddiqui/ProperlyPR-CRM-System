"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { DateFilter } from "@/components/calls/calls-list";
import { FilterMenu, SearchBox } from "@/components/leads/filter-bar";
import {
  actionLabel,
  actionsInGroup,
  AUDIT_GROUPS,
  AUDIT_SYSTEM_SOURCES,
  AUDIT_TARGET_TYPES,
  auditQueryToParams,
  describeAuditRow,
  fieldLabel,
  formatAuditValue,
  hasAuditFilters,
  isAuditTargetType,
  type AuditGroup,
  type AuditPage,
  type AuditQuery,
  type AuditRowView,
} from "@/lib/audit";
import { EXPORT_LIMIT } from "@/lib/lead-query";
import { formatEasternMoment } from "@/lib/time";

/**
 * The audit log's list (unit 6.3): rows newest first with who, what, which
 * record and when (US Eastern), each with an expandable before/after;
 * filters by person (team and system sources), record (type, a label
 * search, or one record), action (a group or one action) and US Eastern
 * days; keyset paging ("Older"); Download CSV of the current filter. One
 * column of cards on phones, so nothing scrolls sideways at 390 px; a grid
 * from `md` up.
 */

interface Props {
  page: AuditPage;
  query: AuditQuery;
}

function useAuditNavigation() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const go = (next: AuditQuery) => {
    const search = auditQueryToParams(next).toString();
    startTransition(() => router.replace(search ? `/audit?${search}` : "/audit", { scroll: false }));
  };
  return { go, isPending };
}

/** "system:justcall" → "JustCall (system)"; a person's label as stored. */
export function actorText(label: string): string {
  const match = /^system:([a-z_]+)(?: \((.*)\))?$/.exec(label);
  if (!match) return label;
  const source = AUDIT_SYSTEM_SOURCES[match[1] as keyof typeof AUDIT_SYSTEM_SOURCES] ?? match[1];
  return match[2] ? `${source}: ${match[2]} (system)` : `${source} (system)`;
}

function actionOptions(): { value: string; label: string }[] {
  return (Object.keys(AUDIT_GROUPS) as AuditGroup[]).flatMap((group) => [
    { value: `group:${group}`, label: `All: ${AUDIT_GROUPS[group]}` },
    ...actionsInGroup(group).map((action) => ({ value: action, label: `${AUDIT_GROUPS[group]} · ${actionLabel(action)}` })),
  ]);
}

function actionSummary(action: string | null): string | null {
  if (!action) return null;
  if (action.startsWith("group:")) return AUDIT_GROUPS[action.slice(6) as AuditGroup] ?? action;
  return actionLabel(action);
}

export function AuditList({ page, query }: Props) {
  const { go, isPending } = useAuditNavigation();
  const set = (patch: Partial<AuditQuery>) => go({ ...query, ...patch, cursor: null });
  const clear = () => go({ q: "", actor: null, targetType: null, targetId: null, action: null, from: null, to: null, cursor: null });
  const exportParams = auditQueryToParams({ ...query, cursor: null }).toString();
  const personLabel = (value: string | null) => (value ? (page.people.find((p) => p.value === value)?.label ?? "Someone") : null);
  const recordLabel = query.targetId ? (page.rows.find((r) => r.targetId === query.targetId)?.targetLabel ?? "One record") : null;

  return (
    <div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" data-tour="audit-filters">
          <SearchBox value={query.q} onSearch={(q) => set({ q })} label="Search the audit log" placeholder="Search record or action" />
          <div className="flex flex-wrap items-center gap-2">
            <FilterMenu
              label="Person"
              summary={personLabel(query.actor)}
              options={page.people}
              selected={query.actor ? [query.actor] : []}
              onChange={(values) => set({ actor: values[0] ?? null })}
              single
            />
            <FilterMenu
              label="Record"
              summary={query.targetType ? AUDIT_TARGET_TYPES[query.targetType] : null}
              options={Object.entries(AUDIT_TARGET_TYPES).map(([value, label]) => ({ value, label }))}
              selected={query.targetType ? [query.targetType] : []}
              onChange={(values) => set({ targetType: isAuditTargetType(values[0]) ? values[0] : null, targetId: null })}
              single
            />
            <FilterMenu
              label="Action"
              summary={actionSummary(query.action)}
              options={actionOptions()}
              selected={query.action ? [query.action] : []}
              onChange={(values) => set({ action: values[0] ?? null })}
              single
            />
            <DateFilter from={query.from} to={query.to} onChange={(from, to) => set({ from, to })} hint="Changes made on these days, US Eastern time." />
            {query.targetId ? (
              <button
                type="button"
                onClick={() => set({ targetId: null })}
                data-filter="record"
                className="inline-flex min-h-10 max-w-[16rem] items-center gap-1.5 rounded-chip border border-carbon bg-carbon px-3 text-sm font-semibold text-sheet"
              >
                <span className="truncate">Only: {recordLabel}</span>
                <span aria-hidden="true">×</span>
                <span className="sr-only">(show every record)</span>
              </button>
            ) : null}
            {hasAuditFilters(query) ? (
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
            href={`/api/audit/export${exportParams ? `?${exportParams}` : ""}`}
            download
            data-download-csv
            data-tour="audit-download"
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-left text-sm font-semibold text-sheet"
          >
            Download CSV
          </a>
        </div>
      </div>

      <p className="mt-3 text-sm text-copy" aria-live="polite">
        {page.rows.length === 0
          ? "Nothing to show"
          : `${page.rows.length} ${page.rows.length === 1 ? "change" : "changes"} on this page, newest first${page.paged ? " (older page)" : ""}`}
        . Times are US Eastern. One download holds the newest {EXPORT_LIMIT.toLocaleString("en-US")} rows of the filter.
      </p>

      <div className={`mt-3 transition-opacity ${isPending ? "opacity-60" : ""}`} aria-busy={isPending} data-tour="audit-rows">
        {page.rows.length === 0 ? (
          <EmptyState filtered={hasAuditFilters(query)} onClear={clear} />
        ) : (
          <>
            <div aria-hidden="true" className="hidden grid-cols-[11rem_minmax(0,14rem)_minmax(0,1fr)_minmax(0,16rem)] gap-3 border-b border-ruling px-3 py-2 text-sm text-copy md:grid">
              <span>When (ET)</span>
              <span>Who</span>
              <span>What</span>
              <span>Record</span>
            </div>
            <ol aria-label="Changes, newest first" className="flex flex-col gap-2 md:gap-0">
              {page.rows.map((row) => (
                <AuditRowItem key={row.id} row={row} onRecord={() => set({ targetType: isAuditTargetType(row.targetType) ? row.targetType : null, targetId: row.targetId })} />
              ))}
            </ol>
          </>
        )}
      </div>

      {page.paged || page.nextCursor ? (
        <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center justify-between gap-3">
          {page.paged ? (
            <button
              type="button"
              onClick={() => go({ ...query, cursor: null })}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold"
            >
              Newest
            </button>
          ) : (
            <span />
          )}
          {page.nextCursor ? (
            <button
              type="button"
              onClick={() => go({ ...query, cursor: page.nextCursor })}
              data-audit-older
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold"
            >
              Older
            </button>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

function AuditRowItem({ row, onRecord }: { row: AuditRowView; onRecord: () => void }) {
  const description = describeAuditRow(row);
  const type = isAuditTargetType(row.targetType) ? AUDIT_TARGET_TYPES[row.targetType] : row.targetType;
  const fields = [...new Set([...Object.keys(row.before ?? {}), ...Object.keys(row.after ?? {})])];
  const details = Object.entries(row.details ?? {}).filter(([key]) => !["organizationId", "leadId", "timelineEntryId"].includes(key));
  return (
    <li data-audit-row={row.id} data-action={row.action} className="rounded-panel bg-sheet p-3 md:rounded-none md:border-b md:border-ruling md:px-3 md:py-2.5">
      <div className="grid min-w-0 gap-1 md:grid-cols-[11rem_minmax(0,14rem)_minmax(0,1fr)_minmax(0,16rem)] md:gap-3">
        <p className="text-sm text-copy md:text-[0.9375rem] md:text-carbon" data-cell="when">
          <time dateTime={row.at}>{formatEasternMoment(row.at)}</time>
        </p>
        <p className="min-w-0 text-[0.9375rem] font-semibold wrap-anywhere md:font-normal" data-cell="who">
          {actorText(row.actorLabel)}
        </p>
        <p className="min-w-0 text-[0.9375rem] wrap-anywhere" data-cell="what">
          {description}
        </p>
        <div className="min-w-0 text-[0.9375rem]" data-cell="record">
          <span className="text-sm text-copy">{type}: </span>
          {row.href ? (
            <Link href={row.href} className="font-semibold wrap-anywhere underline-offset-2 hover:underline">
              {row.targetLabel || "(no name)"}
            </Link>
          ) : (
            <span className="wrap-anywhere">{row.targetLabel || "(no name)"}</span>
          )}
        </div>
      </div>
      {fields.length || details.length || row.targetId ? (
        <details className="mt-1.5 md:ml-[calc(11rem+0.75rem)]">
          <summary className="inline-flex min-h-10 cursor-pointer items-center text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline">
            {fields.length ? "Before and after" : "Details"}
          </summary>
          <div className="mt-1 space-y-2 text-sm">
            {fields.length ? (
              <div>
              <div aria-hidden="true" className="hidden gap-x-3 text-copy sm:grid sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,1fr)]">
                <span>Field</span>
                <span>Before</span>
                <span>After</span>
              </div>
              <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,1fr)]">
                {fields.map((field) => (
                  <FieldChange key={field} field={field} before={row.before?.[field]} after={row.after?.[field]} hasBefore={Boolean(row.before && field in row.before)} hasAfter={Boolean(row.after && field in row.after)} />
                ))}
              </dl>
              </div>
            ) : null}
            {details.length ? (
              <ul className="space-y-0.5 text-copy">
                {details.map(([key, value]) => (
                  <li key={key} className="wrap-anywhere">
                    <span className="font-semibold">{fieldLabel(key)}:</span> {formatAuditValue(key, value)}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="flex flex-wrap gap-x-3 text-copy">
              <span>Source: {row.source}</span>
              {row.targetId ? (
                <button type="button" onClick={onRecord} className="font-semibold underline-offset-2 hover:text-carbon hover:underline">
                  All changes to this record
                </button>
              ) : null}
            </p>
          </div>
        </details>
      ) : null}
    </li>
  );
}

function FieldChange({ field, before, after, hasBefore, hasAfter }: { field: string; before: unknown; after: unknown; hasBefore: boolean; hasAfter: boolean }) {
  return (
    <div className="contents" data-field={field}>
      <dt className="mt-1 font-semibold wrap-anywhere sm:mt-0">{fieldLabel(field)}</dt>
      <dd className="min-w-0 wrap-anywhere whitespace-pre-wrap">
        <span className="text-copy sm:sr-only">Before: </span>
        {hasBefore ? formatAuditValue(field, before) : "—"}
      </dd>
      <dd className="min-w-0 wrap-anywhere whitespace-pre-wrap">
        <span className="text-copy sm:sr-only">After: </span>
        {hasAfter ? formatAuditValue(field, after) : "—"}
      </dd>
    </div>
  );
}

function EmptyState({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center">
      {filtered ? (
        <>
          <p className="text-base font-semibold">No changes match these filters</p>
          <p className="mt-1 text-sm text-copy">Clear the filters, or search for a record by name.</p>
          <button type="button" onClick={onClear} className="mt-4 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
            Clear filters
          </button>
        </>
      ) : (
        <>
          <p className="text-base font-semibold">Nothing recorded yet</p>
          <p className="mx-auto mt-1 max-w-[50ch] text-sm text-copy">Every change made through the CRM appears here as it is made.</p>
        </>
      )}
    </div>
  );
}
