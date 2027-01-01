"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { updateLeadDealAction } from "@/app/actions/deal";
import {
  dealValueInput,
  forecastValue,
  formatUsd,
  parseDealEdit,
  WON_STATUSES,
  type DealEditInput,
  type StatusProbabilities,
} from "@/lib/deal";
import type { LeadSummary } from "@/lib/lead-types";
import { statusLabel } from "@/lib/statuses";
import { easternDate, formatLongDate } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { DetailRow as Row } from "./lead-record-parts";

/**
 * The lead's Deal block (unit 4.1, done rules reporting.md 1, 2 and 3), on the
 * organization record and the slide-over: Deal value, Expected close date,
 * Probability (read-only, the status's % from Settings) and Weighted value
 * (read-only, value × probability, from `forecastValue` so later reports say
 * the same). Anyone who may edit the lead edits the two fields here ("Edit
 * deal", or "Add a value" / "Add a date" when empty); the server checks the
 * person again (`updateLeadDeal`, through `writeLeadChange`).
 *
 * The probability is worked out here from the lead's current status, so a
 * status change (live, from anywhere) moves it with no edit. The expected
 * close date is a calendar date, shown as a date with no time.
 *
 * Unit 4.1b (rule 3): on a Won lead the value is the amount won, so it reads
 * "Won · $12,500", at 100%. Moved off Won, it reads as a plain value again.
 */

type DealLeadView = Pick<LeadSummary, "id" | "organizationName" | "status" | "doNotCall"> &
  Partial<Pick<LeadSummary, "dealValueCents" | "expectedCloseDate">> & {
    canEdit: boolean;
    statusProbabilities: StatusProbabilities;
  };

type Field = keyof DealEditInput;

export function DealFields({
  lead,
  heading,
  onSaved,
}: {
  lead: DealLeadView;
  /** The section's heading element; "Edit deal" sits beside it. */
  heading: React.ReactNode;
  onSaved?: () => void;
}) {
  const [editing, setEditing] = useState<Field | null>(null);
  const value = lead.dealValueCents ?? null;
  const close = lead.expectedCloseDate ?? null;
  const deal = forecastValue(lead, lead.statusProbabilities);
  const won = WON_STATUSES.has(lead.status);
  const add = (field: Field, label: string) =>
    lead.canEdit ? (
      <button
        type="button"
        onClick={() => setEditing(field)}
        className="min-h-10 rounded-chip border border-dashed border-ruling px-3 text-sm font-semibold text-copy hover:border-copy hover:text-carbon"
        data-deal-add={field}
      >
        {label}
      </button>
    ) : (
      <span className="text-copy">None yet</span>
    );

  return (
    <div data-deal-block>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {heading}
        {lead.canEdit && !editing ? (
          <button
            type="button"
            onClick={() => setEditing("dealValue")}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
            data-deal-edit
          >
            Edit deal
          </button>
        ) : null}
      </div>
      {editing ? (
        <DealForm
          lead={lead}
          focus={editing}
          onDone={(saved) => {
            setEditing(null);
            if (saved) onSaved?.();
          }}
        />
      ) : null}
      <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
        <Row term="Deal value">
          {value !== null ? (
            <span className="font-semibold tabular-nums" data-deal="value" data-deal-won={won ? "" : undefined}>
              {won ? `${statusLabel(lead.status)} · ${formatUsd(value)}` : formatUsd(value)}
            </span>
          ) : (
            add("dealValue", won ? "Add the amount won" : "Add a value")
          )}
        </Row>
        <Row term="Expected close">
          {close ? (
            <span className="tabular-nums" data-deal="close">
              {formatLongDate(close)}
            </span>
          ) : (
            add("expectedCloseDate", "Add a date")
          )}
        </Row>
        <Row term="Probability">
          <span data-deal="probability">
            <span className="tabular-nums">{deal.probability}%</span>
            <span className="block text-sm text-copy">
              {deal.notCountedReason
                ? `${deal.notCountedReason}: not counted in forecasts`
                : won
                  ? `${statusLabel(lead.status)}: the value is the amount won`
                  : `From the status, ${statusLabel(lead.status)}`}
            </span>
          </span>
        </Row>
        <Row term="Weighted value">
          <span data-deal="weighted">
            {deal.weighted !== null ? (
              <span className="tabular-nums">{formatUsd(deal.weighted)}</span>
            ) : (
              <span className="text-copy">No value yet</span>
            )}
            {deal.weighted !== null && !deal.countsInForecast ? (
              <span className="block text-sm text-copy">Not counted; the value is kept</span>
            ) : null}
          </span>
        </Row>
      </dl>
    </div>
  );
}

/** The edit form: sends only the fields that changed; an emptied field is cleared. */
function DealForm({ lead, focus, onDone }: { lead: DealLeadView; focus: Field; onDone: (saved: boolean) => void }) {
  const [initial] = useState<Required<DealEditInput>>(() => ({
    dealValue: dealValueInput(lead.dealValueCents),
    expectedCloseDate: lead.expectedCloseDate ?? "",
  }));
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<{ message: string; field: Field | null } | null>(null);
  const [saving, startSaving] = useTransition();
  const local = useLocalChanges();
  const toast = useToast();
  const formId = useId();
  const valueRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const ids = { value: `${formId}-value`, valueHint: `${formId}-value-hint`, close: `${formId}-close`, closeHint: `${formId}-close-hint` };

  useEffect(() => {
    (focus === "expectedCloseDate" ? dateRef : valueRef).current?.focus();
  }, [focus]);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const changes: DealEditInput = {};
    if (values.dealValue.trim() !== initial.dealValue.trim()) changes.dealValue = values.dealValue;
    if (values.expectedCloseDate.trim() !== initial.expectedCloseDate.trim()) changes.expectedCloseDate = values.expectedCloseDate;
    if (Object.keys(changes).length === 0) {
      onDone(false);
      return;
    }
    const checked = parseDealEdit(changes, easternDate());
    if (!checked.ok) {
      setError({ message: checked.error, field: checked.field });
      return;
    }
    setError(null);
    startSaving(async () => {
      local.begin(lead.id);
      let result: Awaited<ReturnType<typeof updateLeadDealAction>>;
      try {
        result = await updateLeadDealAction(lead.id, changes);
      } catch {
        result = { ok: false, error: "The deal wasn't saved. Check your connection and try again." };
      }
      if (!result.ok) {
        setError({ message: result.error, field: null });
        return;
      }
      local.apply(result.data.lead);
      toast({
        message: result.data.changed
          ? `Saved the deal of ${lead.organizationName}.`
          : `Nothing to save: ${lead.organizationName} already had that deal.`,
      });
      onDone(true);
    });
  }

  const control = (field: Field) =>
    `mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy ${
      error?.field === field ? "border-stop" : "border-ruling"
    }`;

  return (
    <form onSubmit={onSubmit} aria-label="Edit deal" className="mt-2 space-y-3 rounded-panel bg-pad p-3" noValidate>
      {error ? (
        <p role="alert" className="rounded-chip border border-stop bg-sheet px-3 py-2 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}
      <div className="min-w-0">
        <label htmlFor={ids.value} className="text-sm font-semibold">
          Deal value (USD)
        </label>
        <div className="flex items-center gap-2">
          <input
            ref={valueRef}
            id={ids.value}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={values.dealValue}
            placeholder="12500"
            aria-invalid={error?.field === "dealValue" ? true : undefined}
            aria-describedby={ids.valueHint}
            onChange={(e) => setValues((v) => ({ ...v, dealValue: e.target.value }))}
            className={control("dealValue")}
            data-deal-input="value"
          />
          {values.dealValue ? <Clear label="Clear deal value" onClear={() => setValues((v) => ({ ...v, dealValue: "" }))} /> : null}
        </div>
        <p id={ids.valueHint} className="mt-1 text-xs text-copy">
          US dollars, cents optional: 12500 or 12500.50. Up to $100,000,000.
        </p>
      </div>
      <div className="min-w-0">
        <label htmlFor={ids.close} className="text-sm font-semibold">
          Expected close date
        </label>
        <div className="flex items-center gap-2">
          <input
            ref={dateRef}
            id={ids.close}
            type="date"
            value={values.expectedCloseDate}
            aria-invalid={error?.field === "expectedCloseDate" ? true : undefined}
            aria-describedby={ids.closeHint}
            onChange={(e) => setValues((v) => ({ ...v, expectedCloseDate: e.target.value }))}
            className={control("expectedCloseDate")}
            data-deal-input="close"
          />
          {values.expectedCloseDate ? (
            <Clear label="Clear expected close date" onClear={() => setValues((v) => ({ ...v, expectedCloseDate: "" }))} />
          ) : null}
        </div>
        <p id={ids.closeHint} className="mt-1 text-xs text-copy">
          A calendar date. Not more than a year in the past.
        </p>
      </div>
      <p className="text-sm text-copy">
        The probability comes from the lead&apos;s status; admins set the % for each status on Settings.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving} className="min-h-11 rounded-chip bg-carbon px-5 text-sm font-semibold text-sheet disabled:opacity-60">
          {saving ? "Saving" : "Save deal"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => onDone(false)}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-5 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function Clear({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClear}
      className="mt-1 min-h-11 shrink-0 rounded-chip px-2 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
    >
      Clear
    </button>
  );
}
