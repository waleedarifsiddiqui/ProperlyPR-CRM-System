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
import type { LeadZone } from "@/lib/lead-zone";
import { obligationOf, obligationTitle } from "@/lib/obligation";
import { formatShortDate } from "@/lib/time";
import { AgreedPreview } from "@/components/time/agreed-preview";
import { TwoZoneTime, useLeadZone } from "@/components/time/two-zone";
import { DetailRow as Row } from "./lead-record-parts";
import { AppointmentLine, ObligationDue, StateDetail, StateTag } from "./obligation-parts";
import { EmailBlockNotice } from "@/components/email/email-block-notice";
import { useLeadEmailBlock } from "./lead-email-block";
import { useLeadActions } from "./use-lead-actions";

/**
 * The lead's working fields (unit 1.6): next step, due date, agreed time (ET)
 * and work tab, shown as ruled rows with an "Edit work details" form. One
 * component for the slide-over and the organization record, so both edit the
 * same way through the same Server Action (`updateLeadWorkAction` →
 * `updateLeadWork` in src/server/leads.ts, which checks the person again).
 *
 * Unit 3.15: the agreed time shows in US Eastern first, then the lead's own
 * time (`TwoZoneTime`). It is entered as Eastern and read as Eastern on the
 * server; the form says so, and shows what the typed time is for the lead.
 *
 * `before` and `after` are extra rows each screen shows around these four
 * (the rep, "Do not call", "Status in CSV").
 *
 * Run 2 (the shared rule, R01): the Work panel's state, next step, due time
 * and owner are the lead's open obligation (`LeadSummary.obligation`), so
 * it says what Today and the lists say; an email that can't go yet offers
 * Add email (`onAddEmail`, the screen's Edit details). The stored next step
 * and due date are shown as history, never as the active step or overdue.
 * The imported work tab is no longer here or editable (lead-states.md 4):
 * it is read-only under the lead's details, "Work tab (imported)".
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
  | "obligation"
  | "assignedRepId"
> &
  Partial<Pick<LeadSummary, "outreachBlock">> &
  // Unit 8.3: what the blocked-email row reads (src/lib/email-blockers.ts).
  Partial<Pick<LeadSummary, "emailAllowed" | "doNotEmail" | "workingEmail" | "publishedEmailCandidate">> & { canEditWork: boolean; canEdit?: boolean };

export function LeadWork({
  lead,
  heading,
  before,
  after,
  onSaved,
  onAddEmail,
}: {
  lead: WorkLead;
  /** The section's heading element; the Edit button sits beside it. */
  heading: React.ReactNode;
  before?: React.ReactNode;
  after?: React.ReactNode;
  onSaved?: () => void;
  /** Run 2 (R01): opens the screen's contact form, for an email owed to a lead with no working address. */
  onAddEmail?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const obligation = obligationOf(lead);
  // --- Unit 8.3 (rep-workflow-fixes.md 3): the owed email or invite, from the one derivation every screen uses. ---
  const emailBlock = useLeadEmailBlock(lead);
  // Unit 3.15: the agreed time in US Eastern first, then the lead's own time.
  const zone = useLeadZone(lead);
  // R06: on a stopped contact (do not call, or paused) the stored next step and due date (an imported
  // "Nurture in 90 days", "Follow-up") are history, not something to do: shown muted, under a line that
  // says so, never as overdue. Run 2's obligation is then `contact_stop`, with nothing due.
  const stopped = lead.doNotCall || Boolean(lead.outreachBlock);
  const past = stopped ? "text-copy" : "";

  return (
    <div data-work-stopped={stopped ? "true" : undefined}>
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
      {stopped && !editing ? (
        <p className="mt-1 text-sm leading-relaxed text-copy" data-work-history>
          Contact stopped: the saved next step and due date below are from before the stop. They are kept as history;
          nothing here is due.
        </p>
      ) : null}
      <dl className="mt-2 divide-y divide-ruling border-y border-ruling">
        {before}
        {editing ? null : (
          <>
            {/* Run 2, the shared rule: state, next step, due time and owner come from the lead's open
                obligation (src/server/obligation.ts), the same as every list and Today. On a stopped
                contact (R06) the obligation is `contact_stop`: nothing to do and nothing due. */}
            <Row term="State">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-work="state">
                <StateTag state={obligation.state} />
                <StateDetail obligation={obligation} />
              </span>
            </Row>
            <Row term="Next step">
              <span data-work="next-step">{obligationTitle(obligation)}</span>
            </Row>
            <Row term="Due">
              <span data-work="due">
                <ObligationDue obligation={obligation} withLabel />
              </span>
            </Row>
            {obligation.appointmentAt && obligation.kind !== "meeting" ? (
              <Row term="Meeting">
                <AppointmentLine obligation={obligation} />
              </Row>
            ) : null}
            {obligation.ownerId ? (
              <Row term="Owner">
                <span data-work="owner">{obligation.ownerName ?? "Someone no longer here"}</span>
              </Row>
            ) : null}
            {/* --- Unit 8.3 (rep-workflow-fixes.md 3): the strongest restriction first, then the address, sender or
                calendar, each with who can resolve it; Review Email allowed opens Edit details here. --- */}
            {emailBlock?.primary ? (
              <Row term="Email">
                <div data-work="blocker">
                  <EmailBlockNotice block={emailBlock} lead={{ ...lead, workingEmail: lead.workingEmail ?? null }} onLead={{ editDetails: onAddEmail }} className="mt-0" />
                </div>
              </Row>
            ) : null}
            <Row term="Agreed time">
              {lead.agreedTime ? (
                <span data-work="agreed" className={`block ${past}`}>
                  <TwoZoneTime instant={lead.agreedTime} zone={zone} variant="row" withDate />
                </span>
              ) : (
                <span className="text-copy">None agreed</span>
              )}
            </Row>
            {/* The stored next step and due date (typed here, or imported) are history: never the active step,
                never overdue (R01: an old "Cold call 2" stays visible, not active; R06: on a stopped contact,
                "before the stop"). The imported work tab is under the lead's details (lead-states.md 4). */}
            {lead.nextStep || lead.dueDate ? (
              <Row term={stopped ? "Saved next step (before the stop)" : "Saved next step"}>
                <span className="text-copy" data-work="saved-step">
                  {lead.nextStep ?? "No step"}
                  {lead.dueDate ? `, dated ${formatShortDate(lead.dueDate)}` : ""}
                  <span className="block text-sm">
                    {stopped ? "History only; nothing is due on a stopped contact." : "History only; the next step above is what is owed."}
                  </span>
                </span>
              </Row>
            ) : null}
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
      <p className="text-sm text-copy">
        The next step and due date saved here are kept with the lead as history. What is owed, and when, comes from the
        lead&apos;s open follow-up step or task (add a task to set one).
      </p>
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
      {/* Run 2 (lead-states.md 4): no work tab field; the imported text is read-only under the lead's details. */}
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
