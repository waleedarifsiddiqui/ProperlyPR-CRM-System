"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { createOrganizationAction } from "@/app/actions/organizations";
import { callReviewTitle } from "@/lib/call-review";
import { REVIEW_REASON_LABELS, type CallReviewView } from "@/lib/import-types";
import type { TeamMember } from "@/lib/lead-types";
import { formatPhone } from "@/lib/phone";
import {
  emptyOrganizationForm,
  parseNewOrganization,
  type OrganizationField,
  type OrganizationFormValues,
} from "@/lib/organization-record";
import { DUPLICATE_REASON_LABELS, type DuplicateMatch } from "@/lib/record-sections";
import { parseHandAddSource, SOURCE_DETAIL_MAX, type HandAddSourceChoice } from "@/lib/lead-source";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { CallDetails } from "@/components/review/call-details";
import { ORGANIZATION_FORM_GROUPS, OrganizationFormField } from "./organization-edit-form";

/**
 * "Add organization" (unit 1.7): the record's edit fields (organization,
 * contact with phone and emails, nonprofit details, research) plus the rep.
 * The rep is nobody by default (unit 2.3c); anyone may pick themselves, and
 * admins and people allowed to assign reps can pick anyone approved. The lead
 * starts as New.
 *
 * If it looks like an organization already in the CRM (same EIN, same name
 * and domain, or same phone), the server adds nothing and says which; the
 * form lists them (with a link when the person may open it) and offers "Add
 * anyway", which adds it and puts it on Review (unit 2.3c). A phone that is a
 * do-not-call lead's number says so: outreach to the new lead is paused until
 * the Review item is resolved. Changing a field clears the warning.
 */
export function AddOrganizationForm({
  userId,
  canAssign,
  team,
  fromCall = null,
  phone: initialPhone = null,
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
  /** Unit 3.9: ten digits to fill the phone in with (the dock's caller card, "Create lead from this call"). */
  phone?: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const local = useLocalChanges();
  const formId = useId();
  const [values, setValues] = useState<OrganizationFormValues>(() => {
    const empty = emptyOrganizationForm();
    const phone = fromCall?.call.phone ?? initialPhone;
    return phone && /^\d{10}$/.test(phone) ? { ...empty, phone: formatPhone(phone) } : empty;
  });
  // Unassigned by default (user decision 2026-12-19, unit 2.3c); since unit 3.3 "unassigned" means the assignment rules pick.
  const [rep, setRep] = useState<string>("unassigned");
  // Unit 4.3b (lead-source.md 2): "How did this lead come to us?", added by hand unless the person picks Referral.
  const [howCame, setHowCame] = useState<HandAddSourceChoice>("hand_add");
  const [referredBy, setReferredBy] = useState("");
  const [error, setError] = useState<{ message: string; field: OrganizationField | "referredBy" | null } | null>(null);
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
    const source = howCame === "referral" ? { kind: howCame, referredBy } : { kind: howCame };
    const sourceChecked = parseHandAddSource(source);
    if (!sourceChecked.ok) {
      setError({ message: sourceChecked.error, field: "referredBy" });
      return;
    }
    setError(null);
    startSaving(async () => {
      const result = await createOrganizationAction({
        values,
        assignedRepId: rep === "unassigned" ? null : rep,
        acknowledgeDuplicates,
        fromCallId: fromCall?.call.callId ?? null,
        source,
      });
      if (!result.ok) {
        setError({ message: result.error, field: null });
        return;
      }
      if (result.data.state === "duplicates") {
        setDuplicates(result.data.duplicates);
        return;
      }
      // Unit 3.3: the assignment rules may have given it to another rep, whose lead this person can't open.
      const lead = result.data.lead;
      const visible = lead !== null && result.data.visible !== false;
      if (lead) local.apply(lead);
      const added = result.data.attachedCall
        ? `Added ${result.data.name} and attached the call.`
        : `Added ${result.data.name}.`;
      const ruled = result.data.assignedByRules
        ? ` The assignment rules gave it to ${lead?.assignedRepId === userId ? "you" : result.data.assignedByRules}.`
        : "";
      const reasons = result.data.reviewReasons;
      toast({
        message: reasons.length
          ? `${added}${ruled} It is on Review: ${reasons.map((r) => REVIEW_REASON_LABELS[r].toLowerCase()).join("; ")}.`
          : `${added}${ruled}`,
        tone: "done",
      });
      router.push(visible ? `/organizations/${result.data.organizationId}` : "/organizations");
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

      {/* Unit 3.35d: one wrapper (same spacing as the form's) so the tour can point at the organization and contact fields. */}
      <div className="space-y-6" data-tour="add-org-fields">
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
      </div>

      {/* Unit 4.3b (lead-source.md 2): where the lead came from; the CRM records it as the lead's source. */}
      <fieldset className="min-w-0" data-how-came data-tour="add-org-source">
        <legend className="text-base font-bold">How did this lead come to us?</legend>
        <div className="mt-3 flex flex-col gap-1 sm:flex-row sm:gap-5">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[0.9375rem]">
            <input
              type="radio"
              name={`${formId}-how-came`}
              value="hand_add"
              checked={howCame === "hand_add"}
              onChange={() => setHowCame("hand_add")}
              className="size-4 accent-carbon"
            />
            Added by hand
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[0.9375rem]">
            <input
              type="radio"
              name={`${formId}-how-came`}
              value="referral"
              checked={howCame === "referral"}
              onChange={() => setHowCame("referral")}
              className="size-4 accent-carbon"
            />
            Referral
          </label>
        </div>
        {howCame === "referral" ? (
          <div className="mt-2 sm:max-w-sm">
            <label htmlFor={`${formId}-referred-by`} className="text-sm font-semibold">
              Referred by
            </label>
            <input
              id={`${formId}-referred-by`}
              value={referredBy}
              required
              maxLength={SOURCE_DETAIL_MAX}
              autoComplete="off"
              aria-invalid={error?.field === "referredBy" || undefined}
              placeholder="Who referred them"
              onChange={(event) => setReferredBy(event.target.value)}
              className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base placeholder:text-copy ${
                error?.field === "referredBy" ? "border-stop" : "border-ruling"
              }`}
            />
          </div>
        ) : null}
        <p className="mt-2 text-sm text-copy">
          {fromCall
            ? "Added by hand is recorded as from a call. Pick Referral if someone sent them to us."
            : "Pick Referral if someone sent them to us, and say who. Only an admin can change this later."}
        </p>
      </fieldset>

      <fieldset className="min-w-0" data-tour="add-org-rep">
        <legend className="text-base font-bold">Rep</legend>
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
            <option value="unassigned">Next rep in the rotation</option>
            <option value={userId}>{me ? `${me.name} (you)` : "You"}</option>
            {canAssign
              ? team
                  .filter((t) => t.status === "approved" && t.id !== userId)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))
              : null}
          </select>
        </div>
        <p className="mt-2 text-sm text-copy">
          {canAssign
            ? "Unless you pick someone, the assignment rules give it to the next rep in the rotation (it stays unassigned if nobody is in it). The lead starts as New, like every new organization."
            : "Unless you pick yourself, the assignment rules give it to the next rep in the rotation (it stays unassigned if nobody is in it); an admin, or someone allowed to assign reps, can change that later. The lead starts as New, like every new organization."}
        </p>
      </fieldset>

      {duplicates ? <DuplicateWarning duplicates={duplicates} /> : null}

      <div className="flex flex-wrap gap-2" data-tour="add-org-save">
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
  const doNotCall = duplicates.some((d) => d.doNotCall);
  return (
    <section
      role="alert"
      aria-labelledby={`${id}-title`}
      data-duplicate-warning
      className="min-w-0 rounded-panel border border-ruling bg-pad p-4"
    >
      <h2 id={`${id}-title`} className="font-bold">
        This may already be in the CRM
      </h2>
      <p className="mt-1 text-sm leading-relaxed">
        {duplicates.length === 1 ? "An organization" : `${duplicates.length} organizations`} already in the CRM{" "}
        {duplicates.length === 1 ? "matches" : "match"} what you entered. Open {duplicates.length === 1 ? "it" : "them"} to
        check, or add this one anyway: two organizations can share a phone number. Adding it anyway puts it on Review for
        someone to check; nothing is merged.
      </p>
      {doNotCall ? (
        <p data-dnc-phone-warning className="hatch mt-3 rounded-panel border border-stop px-3 py-2 text-sm leading-relaxed">
          <span className="font-bold text-stop">This phone is a do-not-call lead&apos;s number.</span> If you add it, the
          CRM won&apos;t call, text, email or export the new lead until someone checks it on Review and marks it resolved.
        </p>
      ) : null}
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
            <span className="text-copy">
              : {d.reasons.map((r) => DUPLICATE_REASON_LABELS[r]).join(", ")}
              {d.doNotCall ? ", do not call" : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
