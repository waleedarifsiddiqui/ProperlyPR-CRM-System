"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { createOrganizationAction } from "@/app/actions/organizations";
import { callReviewTitle } from "@/lib/call-review";
import type { CallReviewView } from "@/lib/import-types";
import type { TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import {
  emptyOrganizationForm,
  parseNewOrganization,
  type OrganizationField,
  type OrganizationFormValues,
} from "@/lib/organization-record";
import { DUPLICATE_REASON_LABELS, type DuplicateMatch } from "@/lib/record-sections";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { CallDetails } from "@/components/review/call-details";
import { ORGANIZATION_FORM_GROUPS, OrganizationFormField } from "./organization-edit-form";

/**
 * "Add organization" (unit 1.7): the record's edit fields (organization,
 * contact with phone and emails, nonprofit details, research) plus the rep.
 * The rep is the person adding it; admins and people allowed to assign reps
 * can pick anyone approved, or nobody. The lead starts as New.
 *
 * If it looks like an organization already in the CRM (same EIN, same name
 * and domain, or same phone), the server adds nothing and says which; the
 * form lists them (with a link when the person may open it) and offers "Add
 * anyway". Changing a field clears the warning.
 */
export function AddOrganizationForm({
  userId,
  canAssign,
  team,
  fromCall = null,
}: {
  userId: string;
  canAssign: boolean;
  team: TeamMember[];
  /**
   * "Add organization from this call" on Review (unit 2.2): the call is shown
   * above the form, its number fills in the phone, and saving attaches the
   * call to the new lead (the server checks the person may sort it out).
   */
  fromCall?: { reason: "unmatched_call" | "multi_match_call"; call: CallReviewView } | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const local = useLocalChanges();
  const formId = useId();
  const [values, setValues] = useState<OrganizationFormValues>(() => {
    const empty = emptyOrganizationForm();
    const phone = fromCall?.call.phone;
    return phone && /^\d{10}$/.test(phone) ? { ...empty, phone: formatPhone(phone) } : empty;
  });
  const [rep, setRep] = useState<string>(userId);
  const [error, setError] = useState<{ message: string; field: OrganizationField | null } | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateMatch[] | null>(null);
  const [saving, startSaving] = useTransition();

  const set = (field: OrganizationField, value: string) => {
    setValues((v) => ({ ...v, [field]: value }));
    setDuplicates(null);
  };

  function submit(acknowledgeDuplicates: boolean) {
    // The server's rules, run here first so the message points at the field.
    const checked = parseNewOrganization(values);
    if (!checked.ok) {
      setError({ message: checked.error, field: checked.field });
      return;
    }
    setError(null);
    startSaving(async () => {
      const result = await createOrganizationAction({
        values,
        assignedRepId: rep === "unassigned" ? null : rep,
        acknowledgeDuplicates,
        fromCallId: fromCall?.call.callId ?? null,
      });
      if (!result.ok) {
        setError({ message: result.error, field: null });
        return;
      }
      if (result.data.state === "duplicates") {
        setDuplicates(result.data.duplicates);
        return;
      }
      local.apply(result.data.lead);
      toast({
        message: result.data.attachedCall
          ? `Added ${result.data.name} and attached the call.`
          : `Added ${result.data.name}.`,
        tone: "done",
      });
      router.push(`/organizations/${result.data.organizationId}`);
    });
  }

  const me = team.find((t) => t.id === userId);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit(false);
      }}
      aria-label="Add organization"
      className="mt-6 space-y-6 rounded-panel bg-sheet p-4 sm:p-5"
      noValidate
    >
      {fromCall ? (
        <section aria-labelledby={`${formId}-call`} data-from-call={fromCall.call.callId} className="min-w-0 rounded-panel border border-ruling bg-pad p-4">
          <h2 id={`${formId}-call`} className="font-bold break-words">
            From a call: {callReviewTitle(fromCall.reason, fromCall.call)}
          </h2>
          <p className="mt-1 text-sm leading-relaxed">
            Saving adds the organization and attaches this call to it: the call&apos;s disposition sets the status, as when
            JustCall matches a call by itself, and the call leaves Review.
          </p>
          <CallDetails call={fromCall.call} />
        </section>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-panel border border-stop px-4 py-3 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}

      {ORGANIZATION_FORM_GROUPS.map((group) => (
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

      <fieldset className="min-w-0">
        <legend className="text-base font-bold">Rep</legend>
        {canAssign ? (
          <div className="mt-3 sm:max-w-sm">
            <label htmlFor={`${formId}-rep`} className="text-sm font-semibold">
              Assigned rep
            </label>
            <select
              id={`${formId}-rep`}
              value={rep}
              onChange={(event) => setRep(event.target.value)}
              className="mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base"
            >
              <option value={userId}>{me ? `${me.name} (you)` : "You"}</option>
              <option value="unassigned">Nobody (unassigned)</option>
              {team
                .filter((t) => t.status === "approved" && t.id !== userId)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
            </select>
          </div>
        ) : (
          <p className="mt-1 text-[0.9375rem]">
            Assigned to you. An admin, or someone allowed to assign reps, can give it to someone else later.
          </p>
        )}
        <p className="mt-2 text-sm text-copy">The lead starts as New, like every new organization.</p>
      </fieldset>

      {duplicates ? <DuplicateWarning duplicates={duplicates} /> : null}

      <div className="flex flex-wrap gap-2">
        {duplicates ? (
          <>
            <button
              type="button"
              disabled={saving}
              onClick={() => submit(true)}
              className="min-h-11 rounded-chip bg-carbon px-5 text-sm font-semibold text-sheet disabled:opacity-60"
            >
              {saving ? "Adding" : "Add anyway"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => setDuplicates(null)}
              className="min-h-11 rounded-chip border border-ruling bg-sheet px-5 text-sm font-semibold hover:border-copy disabled:opacity-60"
            >
              Go back and edit
            </button>
          </>
        ) : (
          <button
            type="submit"
            disabled={saving}
            className="min-h-11 rounded-chip bg-carbon px-5 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            {saving ? "Adding" : fromCall ? "Add organization and attach the call" : "Add organization"}
          </button>
        )}
        <Link
          href={fromCall ? "/review" : "/organizations"}
          className="inline-flex min-h-11 items-center rounded-chip px-3 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
        >
          Cancel
        </Link>
      </div>
    </form>
  );
}

function DuplicateWarning({ duplicates }: { duplicates: DuplicateMatch[] }) {
  const id = useId();
  return (
    <section
      role="alert"
      aria-labelledby={`${id}-title`}
      data-duplicate-warning
      className="rounded-panel border border-ruling bg-pad p-4"
    >
      <h2 id={`${id}-title`} className="font-bold">
        This may already be in the CRM
      </h2>
      <p className="mt-1 text-sm leading-relaxed">
        {duplicates.length === 1 ? "An organization" : `${duplicates.length} organizations`} already in the CRM{" "}
        {duplicates.length === 1 ? "matches" : "match"} what you entered. Open {duplicates.length === 1 ? "it" : "them"} to
        check, or add this one anyway: two organizations can share a phone number.
      </p>
      <ul className="mt-3 space-y-2">
        {duplicates.map((d, i) => (
          <li key={d.organizationId ?? `hidden-${i}`} className="text-[0.9375rem] break-words">
            {d.organizationId ? (
              <Link href={`/organizations/${d.organizationId}`} className="font-semibold underline underline-offset-2">
                {d.name}
              </Link>
            ) : (
              <span className="font-semibold">An organization assigned to another rep</span>
            )}
            <span className="text-copy">: {d.reasons.map((r) => DUPLICATE_REASON_LABELS[r]).join(", ")}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
