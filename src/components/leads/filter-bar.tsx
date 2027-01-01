"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { DUE_FILTERS, hasFilters, leadQueryToParams, type DueFilter, type LeadQuery } from "@/lib/lead-query";
import { DUE_FILTER_LABELS, LEAD_STATE_LABELS, LEAD_STATES, type LeadState } from "@/lib/obligation";
import { batchLabel, type ImportBatchOption } from "@/lib/import-types";
import type { TeamMember } from "@/lib/lead-types";
import { STATUS_META } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { formatLongDate } from "@/lib/time";
import { StatusLamp } from "./status";
import type { TagChip } from "@/lib/tags";
import { LEAD_SOURCE_LABELS, SOURCE_FILTER_OPTIONS, type LeadSource } from "@/lib/lead-source";
// Unit 8.2: the decision reason chip.
import { DECISION_REASON_LABELS } from "@/lib/decision-list";

/**
 * Search and filter chips for the lead lists. Filters live in the URL, so a
 * reload, a shared link or a saved view shows the same list; changing one
 * re-renders the page on the server (the list dims while it loads).
 */

/** Run 2 (R02): the due filters read the lead's obligation; "Due today" includes work already late today. */
export const DUE_LABELS: Record<DueFilter, string> = DUE_FILTER_LABELS;

/** Every filter off (Clear filters), sort and page aside. */
export const NO_FILTERS: Omit<LeadQuery, "sort" | "dir" | "page" | "workTabs"> = {
  q: "",
  statuses: [],
  states: [],
  reps: [],
  due: null,
  batch: null,
  tags: [],
  sources: [],
  hasDeal: false,
  noDeal: false,
  openInForecast: false,
  closeFrom: null,
  closeTo: null,
  closeNone: false,
  noNextStep: false,
  reason: null,
};

/** Unit 4.4: the chips for the Forecast's filters that are on, each with the change that removes it. */
function forecastChips(query: LeadQuery): { key: string; label: string; clear: Partial<LeadQuery> }[] {
  const chips: { key: string; label: string; clear: Partial<LeadQuery> }[] = [];
  if (query.openInForecast) chips.push({ key: "open", label: "Open in forecast", clear: { openInForecast: false } });
  if (query.noDeal && !query.hasDeal) chips.push({ key: "no-deal", label: "No deal value", clear: { noDeal: false } });
  if (query.closeNone) chips.push({ key: "close-none", label: "No expected close date", clear: { closeNone: false } });
  else if (query.closeFrom || query.closeTo) {
    const from = query.closeFrom ? formatLongDate(query.closeFrom) : null;
    const to = query.closeTo ? formatLongDate(query.closeTo) : null;
    const label = from && to ? `Expected close ${from} – ${to}` : from ? `Expected close from ${from}` : `Expected close by ${to}`;
    chips.push({ key: "close", label, clear: { closeFrom: null, closeTo: null } });
  }
  // Unit 4.2: the Overview's "Leads without a next step" opens the list with this on.
  if (query.noNextStep) chips.push({ key: "no-next-step", label: "No next step", clear: { noNextStep: false } });
  // Unit 8.2: the decision reason ("Previously called · Nothing scheduled", ...), from the counted groups.
  if (query.reason) chips.push({ key: "reason", label: DECISION_REASON_LABELS[query.reason], clear: { reason: null } });
  return chips;
}

/** Navigates to the same page with a new query, keeping extra params (e.g. view=board). */
export function useQueryNavigation(basePath: string, extraParams: Record<string, string> = {}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const extra = JSON.stringify(extraParams);
  const go = (next: LeadQuery) => {
    const params = leadQueryToParams(next);
    for (const [k, v] of Object.entries(JSON.parse(extra) as Record<string, string>)) params.set(k, v);
    const search = params.toString();
    startTransition(() => router.replace(search ? `${basePath}?${search}` : basePath, { scroll: false }));
  };
  return { go, isPending };
}

export function FilterBar({
  query,
  onChange,
  team,
  statusOptions,
  showStatus = true,
  batches,
  tags,
  dealFilter = false,
  trailing,
}: {
  query: LeadQuery;
  onChange: (next: LeadQuery) => void;
  team: TeamMember[];
  statusOptions: readonly LeadStatus[];
  showStatus?: boolean;
  /** Unit 4.1: the "Has deal value" chip (the Organizations table). */
  dealFilter?: boolean;
  /** CSV imports to filter by (every import for admins, their own for a rep; leave out to hide the chip). */
  batches?: ImportBatchOption[];
  /** Unit 3.4b: every tag, for the Tag filter ("any of"; leave out to hide the chip). */
  tags?: TagChip[];
  /** A control at the end of the bar, right-aligned where there is room (the board's Columns, unit 1.2c). */
  trailing?: React.ReactNode;
}) {
  const set = (patch: Partial<LeadQuery>) => onChange({ ...query, ...patch, page: 1 });
  const repName = (id: string) => (id === "unassigned" ? "Unassigned" : team.find((t) => t.id === id)?.name ?? "Someone");

  return (
    <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" data-tour="list-filters">
      <SearchBox value={query.q} onSearch={(q) => set({ q })} />
      <div className="flex flex-wrap items-center gap-2">
        {showStatus ? (
          <FilterMenu
            label="Status"
            summary={summarise(query.statuses.map((s) => STATUS_META[s].label))}
            options={statusOptions.map((s) => ({ value: s, label: STATUS_META[s].label, status: s }))}
            selected={query.statuses}
            onChange={(values) => set({ statuses: values as LeadStatus[] })}
          />
        ) : null}
        {/* Run 2 (lead-states.md 2 and 4): the derived state replaced the imported work tab as a filter;
            "Never called" is R03's first-call filter. */}
        <FilterMenu
          label="State"
          summary={summarise(query.states.map((s) => LEAD_STATE_LABELS[s]))}
          // In Trash is left out: these lists never show trashed leads (the Trash page does).
          options={LEAD_STATES.filter((s) => s !== "in_trash").map((s) => ({ value: s, label: LEAD_STATE_LABELS[s] }))}
          selected={query.states}
          onChange={(values) => set({ states: values as LeadState[] })}
        />
        <FilterMenu
          label="Rep"
          summary={summarise(query.reps.map(repName))}
          options={[
            { value: "unassigned", label: "Unassigned" },
            // listTeam (src/server/team.ts) returns approved people only.
            ...team.map((t) => ({ value: t.id, label: t.name })),
          ]}
          selected={query.reps}
          onChange={(values) => set({ reps: values })}
        />
        <FilterMenu
          label="Due"
          single
          summary={query.due ? DUE_LABELS[query.due] : null}
          options={DUE_FILTERS.map((d) => ({ value: d, label: DUE_LABELS[d] }))}
          selected={query.due ? [query.due] : []}
          onChange={(values) => set({ due: (values[0] as DueFilter | undefined) ?? null })}
        />
        {batches && (batches.length || query.batch) ? (
          <FilterMenu
            label="Import"
            single
            bare
            summary={query.batch ? batchLabel(batches.find((b) => b.id === query.batch)) : null}
            options={batches.map((b) => ({
              value: b.id,
              label: `${batchLabel(b)} (${b.fileName})`,
            }))}
            selected={query.batch ? [query.batch] : []}
            onChange={(values) => set({ batch: values[0] ?? null })}
          />
        ) : null}
        {tags && (tags.length || query.tags?.length) ? (
          <FilterMenu
            label="Tag"
            summary={summarise((query.tags ?? []).map((id) => tags.find((t) => t.id === id)?.name ?? "A deleted tag"))}
            options={tags.map((t) => ({ value: t.id, label: t.name }))}
            selected={query.tags ?? []}
            onChange={(values) => set({ tags: values })}
          />
        ) : null}
        {/* Unit 4.3b (lead-source.md 3): where the lead came from ("any of"), like Tag. */}
        <FilterMenu
          label="Source"
          summary={summarise((query.sources ?? []).map((s) => LEAD_SOURCE_LABELS[s]))}
          options={SOURCE_FILTER_OPTIONS.map((s) => ({ value: s, label: LEAD_SOURCE_LABELS[s] }))}
          selected={query.sources ?? []}
          onChange={(values) => set({ sources: values as LeadSource[] })}
        />
        {/* Unit 4.1: on or off, so one chip that says when it is on. */}
        {dealFilter || query.hasDeal ? (
          <button
            type="button"
            aria-pressed={Boolean(query.hasDeal)}
            onClick={() => set({ hasDeal: !query.hasDeal, noDeal: false })}
            data-filter-has-deal
            className={[
              "inline-flex min-h-10 items-center rounded-chip border px-3 text-sm",
              query.hasDeal ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
            ].join(" ")}
          >
            Has deal value
          </button>
        ) : null}
        {/* Unit 4.4: the Forecast's filters, set only by its links; each chip says what it is and removes it. */}
        {forecastChips(query).map((chip) => (
          <button
            key={chip.key}
            type="button"
            onClick={() => set(chip.clear)}
            data-filter-forecast={chip.key}
            aria-label={`Remove filter: ${chip.label}`}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-chip border border-carbon bg-carbon px-3 text-sm font-semibold text-sheet"
          >
            {chip.label}
            <span aria-hidden="true">×</span>
          </button>
        ))}
        {hasFilters(query) ? (
          <button
            type="button"
            onClick={() => onChange({ ...query, ...NO_FILTERS, page: 1 })}
            className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
          >
            Clear filters
          </button>
        ) : null}
      </div>
      {/* Computer-sized windows only, so the phone's bar (and its spacing) is unchanged. */}
      {trailing ? <div className="hidden lg:ml-auto lg:block">{trailing}</div> : null}
    </div>
  );
}

/** The board's filters (status is the board's columns, so it isn't a filter there). */
export function BoardFilterBar({
  query,
  team,
  batches,
  tags,
  trailing,
}: {
  query: LeadQuery;
  team: TeamMember[];
  batches?: ImportBatchOption[];
  /** Unit 3.4b: every tag, for the Tag filter. */
  tags?: TagChip[];
  /** The Columns control (unit 1.2c). */
  trailing?: React.ReactNode;
}) {
  const { go, isPending } = useQueryNavigation("/organizations", { view: "board" });
  return (
    <div className={isPending ? "opacity-60" : ""}>
      <FilterBar
        query={{ ...query, statuses: [] }}
        onChange={go}
        team={team}
        statusOptions={[]}
        showStatus={false}
        batches={batches}
        tags={tags}
        trailing={trailing}
      />
    </div>
  );
}

function summarise(labels: string[]): string | null {
  if (labels.length === 0) return null;
  if (labels.length === 1) return labels[0];
  return `${labels[0]} and ${labels.length - 1} more`;
}

export function SearchBox({
  value,
  onSearch,
  label = "Search organizations",
  placeholder = "Search name, person, phone",
}: {
  value: string;
  onSearch: (q: string) => void;
  label?: string;
  placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const [synced, setSynced] = useState(value);
  // The URL changed from elsewhere (Clear filters, a saved view): follow it.
  if (value !== synced) {
    setSynced(value);
    setText(value);
  }
  const onSearchRef = useRef(onSearch);
  useEffect(() => {
    onSearchRef.current = onSearch;
  });
  useEffect(() => {
    if (text.trim() === value) return;
    const timer = setTimeout(() => onSearchRef.current(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text, value]);

  return (
    <label className="relative block sm:w-72">
      <span className="sr-only">{label}</span>
      <svg aria-hidden="true" viewBox="0 0 20 20" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-copy" fill="none" stroke="currentColor" strokeWidth="1.8">
        <circle cx="8.5" cy="8.5" r="5.5" />
        <path d="M13 13l4 4" />
      </svg>
      <input
        type="search"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={placeholder}
        className="min-h-11 w-full rounded-chip border border-ruling bg-sheet pr-3 pl-9 text-base placeholder:text-copy"
      />
    </label>
  );
}

interface Option {
  value: string;
  label: string;
  status?: LeadStatus;
}

export function FilterMenu({
  label,
  summary,
  options,
  selected,
  onChange,
  single = false,
  bare = false,
}: {
  label: string;
  summary: string | null;
  options: Option[];
  selected: string[];
  onChange: (values: string[]) => void;
  single?: boolean;
  /** Show the summary alone on the chip (it already says what it filters). */
  bare?: boolean;
}) {
  const [open, setOpen] = useState(false);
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

  const toggle = (value: string) => {
    if (single) {
      onChange(selected.includes(value) ? [] : [value]);
      setOpen(false);
      return;
    }
    onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  };

  return (
    <div ref={rootRef} className="sm:relative">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className={[
          "inline-flex min-h-10 max-w-[16rem] items-center gap-1.5 rounded-chip border px-3 text-sm",
          summary ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
        ].join(" ")}
      >
        <span className="truncate">{summary ? (bare ? summary : `${label}: ${summary}`) : label}</span>
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6">
          <path d="M3 4.5l3 3 3-3" />
        </svg>
      </button>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label={label}
          className="fixed inset-x-3 bottom-3 z-[41] max-h-[60dvh] animate-rise overflow-y-auto rounded-panel border border-ruling bg-sheet p-2 shadow-[0_16px_40px_rgb(18_21_49/0.25)] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:mt-1 sm:w-64"
        >
          <ul>
            {options.length === 0 ? <li className="px-2 py-2 text-sm text-copy">Nothing to filter by yet.</li> : null}
            {options.map((option) => (
              <li key={option.value}>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-chip px-2 text-[0.9375rem] hover:bg-wash">
                  <input
                    type={single ? "radio" : "checkbox"}
                    name={single ? panelId : undefined}
                    checked={selected.includes(option.value)}
                    onChange={() => toggle(option.value)}
                    className="size-4 accent-carbon"
                  />
                  {option.status ? <StatusLamp status={option.status} /> : null}
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex justify-between gap-2 border-t border-ruling px-1 pt-2">
            <button
              type="button"
              onClick={() => onChange([])}
              className="min-h-10 rounded-chip px-2 text-sm text-copy hover:text-carbon"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
