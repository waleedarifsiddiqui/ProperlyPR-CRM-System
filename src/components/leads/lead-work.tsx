"use client";

import { useId, useState, useTransition } from "react";
import type { LeadSummary } from "@/lib/lead-types";
import {
  changedWorkFields,
  LEAD_WORK_FIELDS,
  leadWorkFormValues,
  parseLeadWorkEdit,
  type LeadWorkField,
  type LeadWorkValues,
} from "@/lib/lead-work";
import { zoneLabel, type LeadZone } from "@/lib/lead-zone";
import { describeDue, EASTERN, easternDate, easternInstant, formatDayIn, formatShortDate, formatTimeIn } from "@/lib/time";
import { TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { useViewerZone } from "@/components/time/use-now";
import { DetailRow as Row } from "./lead-record-parts";
import { useLeadActions } from "./use-lead-actions";

/**
 * The lead's working fields (unit 1.6): next step, due date, agreed time (ET)
 * and work tab, shown as ruled rows with an "Edit work details" form. One
 * component for the slide-over and the organization record, so both edit the
 * same way through the same Server Action (`updateLeadWorkAction` →
 * `updateLeadWork` in src/server/leads.ts, which checks the person again).
 *
 * Unit 3.0: the agreed time shows in the lead's zone first, then the
 * viewer's (`TwoZoneTime`). It is still entered as Eastern; the form says so,
 * and shows what the typed time is for the lead and for the viewer.
 *
 * `before` and `after` are extra rows each screen shows around these four
 * (the rep, "Do not call", "Status in CSV").
 */

type WorkLead = Pick<
  LeadSummary,
  | "id"
  | "organizationName"
  | "status"
  | "nextStep"
  | "dueDate"
  | "agreedTime"
  | "workTab"
  | "doNotCall"
  | "mailingAddress"
  | "phone"
> & { canEditWork: boolean };

export function LeadWork({
  lead,
  heading,
  before,
  after,
  onSaved,
}: {
  lead: WorkLead;
  /** The section's heading element; the Edit button sits beside it. */
  heading: React.ReactNode;
  before?: React.ReactNode;
  after?: React.ReactNode;
  onSaved?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const today = easternDate();
  // Unit 3.0: the agreed time in the lead's zone first, then the viewer's.
  const zone = useLeadZone(lead);

  return (
    <div>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {heading}
        {lead.canEditWork && !editing ? (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Edit work details
          </button>
        ) : null}
      </div>
      {editing ? (
        <LeadWorkForm
          lead={lead}
          zone={zone}
          onDone={(saved) => {
            setEditing(false);
            if (saved) onSaved?.();
          }}
        />
      ) : null}
      <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
        {before}
        {editing ? null : (
          <>
            <Row term="Next step">
              {lead.nextStep ? (
                <span data-work="next-step">{lead.nextStep}</span>
              ) : (
                <span className="text-copy">None set</span>
              )}
            </Row>
            <Row term="Due">
              {lead.dueDate ? (
                <span data-work="due" className={lead.dueDate < today && !lead.doNotCall ? "font-semibold text-stop" : ""}>
                  {describeDue(lead.dueDate, today)}
                  {describeDue(lead.dueDate, today) !== formatShortDate(lead.dueDate)
                    ? ` (${formatShortDate(lead.dueDate)})`
                    : ""}
                </span>
              ) : (
                <span className="text-copy">No due date</span>
              )}
            </Row>
            <Row term="Agreed time">
              {lead.agreedTime ? (
                <span data-work="agreed" className="block">
                  <TwoZoneTime instant={lead.agreedTime} zone={zone} variant="row" withDate />
                </span>
              ) : (
                <span className="text-copy">None agreed</span>
              )}
            </Row>
            <Row term="Work tab">{lead.workTab ?? <span className="text-copy">None</span>}</Row>
          </>
        )}
        {after}
      </dl>
    </div>
  );
}

/**
 * The edit form. Sends only the fields that changed; an emptied field is
 * cleared. The same rules as the server run first, so a message can point at
 * the field; the server checks everything again.
 */
function LeadWorkForm({
  lead,
  zone,
  onDone,
}: {
  lead: WorkLead;
  zone: LeadZone | null;
  onDone: (saved: boolean) => void;
}) {
  const [initial] = useState(() => leadWorkFormValues(lead));
  const [values, setValues] = useState<LeadWorkValues>(initial);
  const [error, setError] = useState<{ message: string; field: LeadWorkField | null } | null>(null);
  const [saving, startSaving] = useTransition();
  const { saveWork } = useLeadActions();
  const formId = useId();
  const ids = {
    nextStep: `${formId}-next-step`,
    dueDate: `${formId}-due-date`,
    agreedTime: `${formId}-agreed-time`,
    agreedHint: `${formId}-agreed-hint`,
    agreedPreview: `${formId}-agreed-preview`,
    workTab: `${formId}-work-tab`,
  };

  const set = (field: LeadWorkField, value: string) => setValues((v) => ({ ...v, [field]: value }));

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const changes = changedWorkFields(initial, values);
    if (Object.keys(changes).length === 0) {
      onDone(false);
      return;
    }
    const checked = parseLeadWorkEdit(changes);
    if (!checked.ok) {
      setError({ message: checked.error, field: checked.field });
      return;
    }
    setError(null);
    startSaving(async () => {
      const result = await saveWork(lead, changes);
      if (!result.ok) {
        setError({ message: result.error, field: null });
        return;
      }
      onDone(true);
    });
  }

  const control = (field: LeadWorkField) =>
    `mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy ${
      error?.field === field ? "border-stop" : "border-ruling"
    }`;
  const invalid = (field: LeadWorkField) => (error?.field === field ? true : undefined);

  return (
    <form onSubmit={onSubmit} aria-label="Edit work details" className="mt-2 space-y-3 rounded-panel bg-pad p-3" noValidate>
      {error ? (
        <p role="alert" className="rounded-chip border border-stop bg-sheet px-3 py-2 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}
      <div>
        <label htmlFor={ids.nextStep} className="text-sm font-semibold">
          {LEAD_WORK_FIELDS.nextStep.label}
        </label>
        <textarea
          id={ids.nextStep}
          rows={2}
          maxLength={LEAD_WORK_FIELDS.nextStep.max}
          value={values.nextStep}
          aria-invalid={invalid("nextStep")}
          placeholder="What happens next, e.g. Send the case studies"
          onChange={(e) => set("nextStep", e.target.value)}
          className={`${control("nextStep")} py-2`}
        />
      </div>
      {/* One column: the form sits in the 30rem slide-over and the record's
          narrow column, where two date-time inputs side by side cut off the time. */}
      <div className="grid gap-3">
        <div className="min-w-0">
          <label htmlFor={ids.dueDate} className="text-sm font-semibold">
            {LEAD_WORK_FIELDS.dueDate.label}
          </label>
          <div className="flex items-center gap-2">
            <input
              id={ids.dueDate}
              type="date"
              value={values.dueDate}
              aria-invalid={invalid("dueDate")}
              onChange={(e) => set("dueDate", e.target.value)}
              className={`${control("dueDate")} min-h-11`}
            />
            {values.dueDate ? (
              <ClearButton label={`Clear ${LEAD_WORK_FIELDS.dueDate.label.toLowerCase()}`} onClear={() => set("dueDate", "")} />
            ) : null}
          </div>
        </div>
        <div className="min-w-0">
          <label htmlFor={ids.agreedTime} className="text-sm font-semibold">
            {LEAD_WORK_FIELDS.agreedTime.label}
          </label>
          <div className="flex items-center gap-2">
            <input
              id={ids.agreedTime}
              type="datetime-local"
              step={60}
              value={values.agreedTime}
              aria-invalid={invalid("agreedTime")}
              aria-describedby={`${ids.agreedHint} ${ids.agreedPreview}`}
              onChange={(e) => set("agreedTime", e.target.value)}
              className={`${control("agreedTime")} min-h-11`}
            />
            {values.agreedTime ? (
              <ClearButton label="Clear agreed time" onClear={() => set("agreedTime", "")} />
            ) : null}
          </div>
          <p id={ids.agreedHint} className="mt-1 text-xs text-copy">
            Enter it in US Eastern time (ET), wherever you are.
          </p>
          <AgreedPreview id={ids.agreedPreview} value={values.agreedTime} zone={zone} />
        </div>
      </div>
      <div>
        <label htmlFor={ids.workTab} className="text-sm font-semibold">
          {LEAD_WORK_FIELDS.workTab.label}
        </label>
        <input
          id={ids.workTab}
          type="text"
          maxLength={LEAD_WORK_FIELDS.workTab.max}
          autoComplete="off"
          value={values.workTab}
          aria-invalid={invalid("workTab")}
          onChange={(e) => set("workTab", e.target.value)}
          className={`${control("workTab")} min-h-11`}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={saving}
          className="min-h-11 rounded-chip bg-carbon px-5 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {saving ? "Saving" : "Save work details"}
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

/**
 * What the Eastern time being typed is for the lead (when their zone is known
 * and isn't Eastern) and for the viewer (when they aren't on Eastern time).
 * Nothing until the input holds a whole date and time.
 */
function AgreedPreview({ id, value, zone }: { id: string; value: string; zone: LeadZone | null }) {
  const viewer = useViewerZone();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  const instant = match ? easternInstant(match[1], Number(match[2]), Number(match[3])) : null;

  let forLead: string | null = null;
  let forViewer: string | null = null;
  if (instant && !Number.isNaN(instant.getTime())) {
    const at = (other: string) => `${formatDayIn(instant, other)}, ${formatTimeIn(instant, other)}`;
    const eastern = at(EASTERN);
    if (zone && at(zone.zone) !== eastern) forLead = `${at(zone.zone)} ${zone.label}`;
    if (viewer && at(viewer) !== eastern) forViewer = `${at(viewer)} ${zoneLabel(viewer, instant)}`;
  }

  return (
    <p id={id} aria-live="polite" data-agreed-preview className="mt-1 text-xs empty:hidden">
      {forLead ? (
        <span className="block" data-preview="lead">
          Lead&apos;s time <span className="font-semibold">{forLead}</span> ({zone?.place})
        </span>
      ) : null}
      {forViewer ? (
        <span className="block" data-preview="viewer">
          Your time <span className="font-semibold">{forViewer}</span>
        </span>
      ) : null}
    </p>
  );
}

function ClearButton({ label, onClear }: { label: string; onClear: () => void }) {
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
