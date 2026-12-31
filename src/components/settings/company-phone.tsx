"use client";

import { startTransition, useId, useState, useSyncExternalStore } from "react";
import { saveCompanyPhoneAction } from "@/app/actions/email-templates";
import { useToast } from "@/components/workspace/toasts";
import { parseCompanyPhone, SIGN_OFF_NAME } from "@/lib/email-templates";
import { formatPhone } from "@/lib/phone";
import { formatEastern } from "@/lib/tasks";

export interface CompanyPhoneInitial {
  phone: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
}

/**
 * Settings → "Company phone" (unit 5.2; done rule follow-up.md 9b: emails
 * are signed "ProperlyPR" with the one shared phone, never with the rep's
 * name or phone). Admins only: the page decides, and the action checks again.
 * Shows how every email will end with the saved number, or with "ProperlyPR"
 * alone while none is set. Empty and saved removes it.
 */
export function CompanyPhoneCard({ initial }: { initial: CompanyPhoneInitial }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(initial.phone ? formatPhone(initial.phone) : "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const parsed = parseCompanyPhone(value);
  const changed = !parsed.ok || parsed.phone !== saved.phone;

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveCompanyPhoneAction>>;
      try {
        result = await saveCompanyPhoneAction(value);
      } catch {
        result = { ok: false, error: "The company phone wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setSaved(result.data);
      setValue(result.data.phone ? formatPhone(result.data.phone) : "");
      toast({
        message: result.data.phone
          ? `Company phone saved: ${formatPhone(result.data.phone)}. Emails are signed with it from now on.`
          : `Company phone removed. Emails are signed ${SIGN_OFF_NAME} alone.`,
      });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-company-phone>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Company phone
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Every email from the CRM, whoever writes it, is signed {SIGN_OFF_NAME} with this number: the AI drafts and the
        follow-up templates. Never a rep&apos;s own name or phone.
      </p>
      <figure className="mt-3 rounded-chip border border-ruling bg-pad px-3 py-2 text-sm" data-company-phone-preview>
        <figcaption className="text-xs text-copy">How emails end</figcaption>
        <p className="mt-1 leading-relaxed whitespace-pre-line">
          {"Best,\n"}
          {SIGN_OFF_NAME}
          {saved.phone ? `\n${formatPhone(saved.phone)}` : null}
        </p>
      </figure>
      <form onSubmit={onSubmit} noValidate aria-label="Company phone" className="mt-3 space-y-3">
        {/* Unavailable until hydrated: a number typed before then would show but not reach the form's state. */}
        <fieldset disabled={!hydrated} className="m-0 min-w-0 space-y-3 border-0 p-0">
          <div>
            <label htmlFor={`${id}-phone`} className="text-sm font-semibold">
              Phone number
            </label>
            <input
              id={`${id}-phone`}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              value={value}
              aria-invalid={problem ? true : undefined}
              aria-describedby={`${id}-hint`}
              placeholder="(415) 555-0100"
              onChange={(event) => setValue(event.target.value)}
              className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${problem ? "border-stop" : "border-ruling"}`}
            />
            <p id={`${id}-hint`} className="mt-1 text-xs text-copy">
              A US number with its area code. Leave it empty and save to sign emails {SIGN_OFF_NAME} alone.
              {saved.updatedAt ? ` Last changed${saved.updatedByName ? ` by ${saved.updatedByName}` : ""}, ${formatEastern(saved.updatedAt)}.` : ""}
            </p>
            {problem ? (
              <p role="alert" className="mt-1 text-sm font-semibold text-stop">
                {problem}
              </p>
            ) : null}
          </div>
          <button
            type="submit"
            disabled={busy || !changed}
            className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
          >
            {busy ? "Saving" : "Save company phone"}
          </button>
        </fieldset>
      </form>
    </section>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as notification-digest.tsx). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
