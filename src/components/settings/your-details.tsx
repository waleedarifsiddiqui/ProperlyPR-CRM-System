"use client";

import { startTransition, useId, useState } from "react";
import { saveMyPhoneAction } from "@/app/actions/email-templates";
import { useToast } from "@/components/workspace/toasts";
import { parseRepPhone } from "@/lib/email-templates";
import { formatPhone } from "@/lib/phone";

/**
 * Settings → "Your details" (unit 3.7a-2): the person's own phone number,
 * for every signed-in person, their own only (the action changes the
 * caller's row and nobody else's). Until unit 5.2 follow-up emails were
 * signed with it and the account's name; since then (done rule follow-up.md
 * 9b) never; since unit 3.23 (sender-identity.md) every email ends with Hunza
 * Khan's signature and the company phone, and the card says so. The phone is
 * kept on the person's record.
 */
export function YourDetailsCard({ initial }: { initial: { name: string; phone: string | null } }) {
  const id = useId();
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(initial.phone ? formatPhone(initial.phone) : "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const parsed = parseRepPhone(value);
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
      let result: Awaited<ReturnType<typeof saveMyPhoneAction>>;
      try {
        result = await saveMyPhoneAction(value);
      } catch {
        result = { ok: false, error: "Your phone wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setSaved(result.data);
      setValue(result.data.phone ? formatPhone(result.data.phone) : "");
      toast({ message: result.data.phone ? `Saved your phone: ${formatPhone(result.data.phone)}.` : "Removed your phone." });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-your-details data-tour="settings-your-details">
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Your details
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Your phone number, kept with your account, <span className="font-semibold text-carbon">{saved.name}</span>. Emails
        aren&apos;t signed with it: every email from the CRM ends with Hunza Khan&apos;s signature and the company phone an admin
        sets.
      </p>
      <form onSubmit={onSubmit} noValidate aria-label="Your details" className="mt-3 space-y-3">
        <div>
          <label htmlFor={`${id}-phone`} className="text-sm font-semibold">
            Your phone
          </label>
          <input
            id={`${id}-phone`}
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={value}
            aria-invalid={problem ? true : undefined}
            aria-describedby={`${id}-hint`}
            placeholder="(415) 555-0100"
            onChange={(event) => setValue(event.target.value)}
            className={`mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${problem ? "border-stop" : "border-ruling"}`}
          />
          <p id={`${id}-hint`} className="mt-1 text-xs text-copy">
            A US number, the one leads should call you back on. Leave it empty to remove it.
          </p>
          {problem ? (
            <p role="alert" className="mt-1 text-sm font-semibold text-stop">
              {problem}
            </p>
          ) : null}
        </div>
        <button type="submit" disabled={busy || !changed} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {busy ? "Saving" : "Save phone"}
        </button>
      </form>
    </section>
  );
}
