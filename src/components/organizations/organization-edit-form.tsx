"use client";

import { useEffect, useId, useState, useTransition } from "react";
import { updateLeadSourceAction, updateOrganizationAction } from "@/app/actions/organizations";
import type { LeadDetail } from "@/lib/lead-types";
import { LEAD_SOURCE_LABELS, LEAD_SOURCES, parseSourceCorrection, sourceText, SOURCE_DETAIL_MAX } from "@/lib/lead-source";
import {
  changedFields,
  ORGANIZATION_FIELDS,
  organizationFormValues,
  parseOrganizationEdit,
  type OrganizationDetails,
  type OrganizationField,
  type OrganizationFormValues,
} from "@/lib/organization-record";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * Editing an organization's details and its contact, on the organization
 * record. Sends only the fields that changed; the server checks the person
 * may edit (admins, and reps on their own and unassigned leads) and validates
 * every value.
 */

/** The form's sections, shared with "Add organization" (unit 1.7). */
export const ORGANIZATION_FORM_GROUPS: { legend: string; hint?: string; fields: OrganizationField[]; needsLead?: boolean }[] = [
  { legend: "Organization", fields: ["name", "industry", "website", "domain", "mailingAddress", "mission"] },
  {
    legend: "Contact",
    // Unit 3.10: the person, role, phone and working email are the primary contact's (the lead mirrors it);
    // other contacts are added and edited in the Contacts list.
    hint: "Person, role, phone and working email are the primary contact's. More contacts are added in the record's Contacts list.",
    fields: ["personName", "contactRole", "phone", "workingEmail", "publishedEmailCandidate", "emailAllowed", "permissionEvidence"],
    needsLead: true,
  },
  {
    legend: "Nonprofit details (optional)",
    hint: "Only for nonprofits. Leave them empty for any other kind of organization.",
    fields: ["ein", "focusArea", "reportedRevenueUsd", "taxPeriod"],
  },
  { legend: "Research", fields: ["researchNotes", "researchSource"] },
];

const PLACEHOLDERS: Partial<Record<OrganizationField, string>> = {
  website: "https://example.org",
  domain: "example.org",
  phone: "(609) 555-0100",
  workingEmail: "name@example.org",
  publishedEmailCandidate: "info@example.org",
  ein: "12-3456789",
  focusArea: "B82",
  reportedRevenueUsd: "250000",
  taxPeriod: "2025-06",
};

const WIDE: ReadonlySet<OrganizationField> = new Set(["name", "mailingAddress", "mission", "permissionEvidence", "researchNotes"]);

export function OrganizationEditForm({
  organization,
  lead,
  onDone,
  focusField,
}: {
  organization: OrganizationDetails;
  lead: LeadDetail | null;
  onDone: () => void;
  /** Run 2 (R01): the field to put the cursor in when the form opens (Add email opens it on the working email). */
  focusField?: OrganizationField;
}) {
  const [initial] = useState(() => organizationFormValues(organization, lead));
  const [values, setValues] = useState<OrganizationFormValues>(initial);
  const [error, setError] = useState<{ message: string; field: OrganizationField | "source" | null } | null>(null);
  const [saving, startSaving] = useTransition();
  // Unit 4.3b (lead-source.md 4): where the lead came from; only an admin may change it (the server checks).
  // The starting values, fixed when the form opens (like `initial` above), so a live update can't move them.
  const [initialSource] = useState<{ source: string; detail: string }>(() => ({
    source: lead?.source ?? "unknown",
    detail: lead && lead.sourceDetailOf === lead.source ? (lead.sourceDetail ?? "") : "",
  }));
  const [source, setSource] = useState(initialSource);
  const canEditSource = Boolean(lead?.canEditSource);
  const toast = useToast();
  const local = useLocalChanges();
  const formId = useId();

  useEffect(() => {
    if (!focusField) return;
    const input = document.getElementById(`${formId}-${focusField}`);
    input?.focus();
    input?.scrollIntoView({ block: "center" });
  }, [focusField, formId]);

  const set = (field: OrganizationField, value: string) => setValues((v) => ({ ...v, [field]: value }));

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const changes = changedFields(initial, values);
    const sourceChanged =
      canEditSource && lead !== null && (source.source !== initialSource.source || source.detail.trim() !== initialSource.detail.trim());
    if (Object.keys(changes).length === 0 && !sourceChanged) {
      onDone();
      return;
    }
    // The same rules the server applies, run here first so the message can
    // point at the field it is about. The server still checks everything.
    const checked = parseOrganizationEdit(changes);
    if (!checked.ok) {
      setError({ message: checked.error, field: checked.field });
      return;
    }
    if (sourceChanged) {
      const sourceChecked = parseSourceCorrection(source);
      if (!sourceChecked.ok) {
        setError({ message: sourceChecked.error, field: "source" });
        return;
      }
    }
    setError(null);
    startSaving(async () => {
      if (lead) local.begin(lead.id);
      let changedAny = false;
      if (Object.keys(changes).length) {
        const result = await updateOrganizationAction(organization.id, changes);
        if (!result.ok) {
          setError({ message: result.error, field: null });
          return;
        }
        if (result.data.lead) local.apply(result.data.lead);
        changedAny = result.data.changed.length > 0;
      }
      // Unit 4.3b: an admin's correction of the source, saved after the details (its own timeline row).
      if (sourceChanged && lead) {
        const result = await updateLeadSourceAction(lead.id, { source: source.source, detail: source.detail });
        if (!result.ok) {
          setError({
            message: changedAny ? `The details were saved, but the source wasn't: ${result.error}` : result.error,
            field: "source",
          });
          return;
        }
        if (result.data.lead) local.apply(result.data.lead);
        changedAny = changedAny || result.data.changed;
      }
      const savedName = values.name.trim() || organization.name;
      toast({
        message: changedAny ? `Saved changes to ${savedName}.` : `Nothing to save: ${savedName} already had those details.`,
      });
      onDone();
    });
  }

  return (
    <form onSubmit={onSubmit} aria-label="Edit details" className="space-y-6" noValidate>
      {error ? (
        <p role="alert" className="rounded-panel border border-stop px-4 py-3 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}
      {ORGANIZATION_FORM_GROUPS.filter((g) => !g.needsLead || lead).map((group) => (
        <fieldset key={group.legend} className="min-w-0">
          <legend className="text-base font-bold">{group.legend}</legend>
          {group.hint ? <p className="mt-0.5 text-sm text-copy">{group.hint}</p> : null}
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {group.fields.map((field) => (
              <OrganizationFormField
                key={field}
                id={`${formId}-${field}`}
                field={field}
                value={values[field]}
                invalid={error?.field === field}
                onChange={(value) => set(field, value)}
              />
            ))}
          </div>
        </fieldset>
      ))}
      {lead ? (
        <SourceFieldset
          id={`${formId}-source`}
          canEdit={canEditSource}
          value={source}
          initial={initialSource}
          current={sourceText(lead.source, lead.sourceDetailOf === lead.source ? lead.sourceDetail : null)}
          invalid={error?.field === "source"}
          onChange={setSource}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={saving}
          className="min-h-11 rounded-chip bg-carbon px-5 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          {saving ? "Saving" : "Save changes"}
        </button>
        <button
          type="button"
          onClick={onDone}
          disabled={saving}
          className="min-h-11 rounded-chip border border-ruling bg-sheet px-5 text-sm font-semibold hover:border-copy disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** One labelled input of the organization form (edit and add). */
export function OrganizationFormField({
  id,
  field,
  value,
  invalid,
  onChange,
}: {
  id: string;
  field: OrganizationField;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const spec = ORGANIZATION_FIELDS[field];
  const control =
    "block w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy " +
    (invalid ? "border-stop" : "border-ruling");
  return (
    <div className={WIDE.has(field) ? "sm:col-span-2" : ""}>
      <label htmlFor={id} className="text-sm font-semibold">
        {spec.label}
      </label>
      {spec.kind === "emailAllowed" ? (
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={`mt-1 min-h-11 ${control}`}>
          <option value="unknown">Not known yet</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      ) : spec.kind === "long" ? (
        <textarea
          id={id}
          value={value}
          rows={3}
          maxLength={5000}
          aria-invalid={invalid || undefined}
          onChange={(e) => onChange(e.target.value)}
          className={`mt-1 py-2 ${control}`}
        />
      ) : (
        <input
          id={id}
          value={value}
          required={spec.kind === "required"}
          aria-invalid={invalid || undefined}
          type={spec.kind === "phone" ? "tel" : spec.kind === "email" ? "email" : "text"}
          inputMode={spec.kind === "revenue" ? "numeric" : undefined}
          autoComplete="off"
          placeholder={PLACEHOLDERS[field]}
          onChange={(e) => onChange(e.target.value)}
          className={`mt-1 min-h-11 ${control}`}
        />
      )}
    </div>
  );
}

/**
 * Unit 4.3b (done rule lead-source.md 4, "set by the system; only admins can
 * correct it"): admins pick the source and its detail; everyone else reads it.
 */
function SourceFieldset({
  id,
  canEdit,
  value,
  initial,
  current,
  invalid,
  onChange,
}: {
  id: string;
  canEdit: boolean;
  value: { source: string; detail: string };
  /** The source and detail the form opened with (going back to that source brings its detail back). */
  initial: { source: string; detail: string };
  /** The source as the record shows it now ("CSV: organizations.csv"). */
  current: string;
  invalid: boolean;
  onChange: (value: { source: string; detail: string }) => void;
}) {
  const control =
    "mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy " +
    (invalid ? "border-stop" : "border-ruling");
  return (
    <fieldset className="min-w-0" data-source-fieldset>
      <legend className="text-base font-bold">Source</legend>
      {canEdit ? (
        <>
          <p className="mt-0.5 text-sm text-copy">
            Where the lead came from. The CRM sets it when the lead is added; correct it here if it is wrong. The change is
            recorded on the timeline.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-kind`} className="text-sm font-semibold">
                Source
              </label>
              <select
                id={`${id}-kind`}
                value={value.source}
                // A new kind of source starts with an empty detail, so an old file name can't stay attached to it;
                // going back to the source the form opened with brings its detail back.
                onChange={(e) => {
                  const next = e.target.value;
                  onChange({ source: next, detail: next === value.source ? value.detail : next === initial.source ? initial.detail : "" });
                }}
                className={control}
              >
                {LEAD_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {LEAD_SOURCE_LABELS[s]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${id}-detail`} className="text-sm font-semibold">
                {value.source === "referral" ? "Referred by" : "Source detail (optional)"}
              </label>
              <input
                id={`${id}-detail`}
                value={value.detail}
                maxLength={SOURCE_DETAIL_MAX}
                autoComplete="off"
                aria-invalid={invalid || undefined}
                placeholder={value.source === "referral" ? "Who referred them" : "File, campaign or workflow name"}
                onChange={(e) => onChange({ ...value, detail: e.target.value })}
                className={control}
              />
            </div>
          </div>
        </>
      ) : (
        <p className="mt-1 text-[0.9375rem]">
          <span className="break-words">{current}</span>
          <span className="block text-sm text-copy">Set by the CRM when the lead was added. Only an admin can change it.</span>
        </p>
      )}
    </fieldset>
  );
}
