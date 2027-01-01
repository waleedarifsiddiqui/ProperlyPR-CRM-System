"use client";

import { startTransition, useId, useState, useSyncExternalStore } from "react";
import { resetEmailSignatureAction, saveEmailSignatureAction } from "@/app/actions/email-templates";
import { useToast } from "@/components/workspace/toasts";
import { SHARED_SENDER_FROM } from "@/lib/shared-sender";
import { DEFAULT_SIGNATURE, fillSignature, parseSignatureInput, SIGNATURE_MAX, SIGNATURE_PHONE_TOKEN } from "@/lib/signature";
import { formatEastern } from "@/lib/tasks";

export interface EmailSignatureInitial {
  text: string;
  isDefault: boolean;
  savedAt: string | null;
  savedByName: string | null;
}

/**
 * Settings → "Email signature" (unit 3.23; done rule sender-identity.md 2:
 * "Every email ends with Hunza's signature: his name, title, ProperlyPR, the
 * company phone (the one already set on Settings), and the website. An admin
 * edits the signature text on Settings"). Admins only: the page decides, and
 * the actions check again. Beside "Company phone": `{company_phone}` in the
 * text is that number (`companyPhone` comes from the page, so it follows a
 * save there), and the preview shows the signature exactly as every email
 * ends with it. "Put back the default" asks first. While the default is in
 * use the card says the title and the website are still to be added.
 */
export function EmailSignatureCard({ initial, companyPhone }: { initial: EmailSignatureInitial; companyPhone: string | null }) {
  const id = useId();
  const toast = useToast();
  const hydrated = useHydrated();
  const [saved, setSaved] = useState(initial);
  const [text, setText] = useState(initial.text);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const parsed = parseSignatureInput(text);
  const changed = !parsed.ok || parsed.signature !== saved.text;
  // The preview follows the text being typed while it is valid, else what is saved.
  const preview = fillSignature(parsed.ok ? parsed.signature : saved.text, companyPhone);

  function applySaved(view: EmailSignatureInitial) {
    setSaved(view);
    setText(view.text);
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveEmailSignatureAction>>;
      try {
        result = await saveEmailSignatureAction(parsed.signature);
      } catch {
        result = { ok: false, error: "The signature wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      applySaved(result.data);
      toast({ message: "Signature saved. Every email from the CRM ends with it from now on." });
    });
  }

  function reset() {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof resetEmailSignatureAction>>;
      try {
        result = await resetEmailSignatureAction();
      } catch {
        result = { ok: false, error: "The default signature wasn't put back. Check your connection and try again." };
      }
      setBusy(false);
      setConfirmReset(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setProblem(null);
      applySaved(result.data);
      toast({ message: "Put back the default signature." });
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4" data-email-signature-settings>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Email signature
      </h2>
      <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
        Every email from the CRM goes out as <span className="break-all">{SHARED_SENDER_FROM}</span> and ends with this
        signature, whoever writes it: from the record, a follow-up step, a template, an AI draft or the dock. Reps see it under
        the message and can&apos;t change it. Never a rep&apos;s own name or phone.
      </p>
      {saved.isDefault ? (
        <p className="mt-2 rounded-chip bg-slip-wash px-3 py-2 text-sm text-carbon" data-email-signature-incomplete>
          Add Hunza&apos;s title (under his name) and the website (at the end): the CRM doesn&apos;t know them.
        </p>
      ) : null}
      <figure className="mt-3 rounded-chip border border-ruling bg-pad px-3 py-2 text-sm" data-email-signature-preview>
        <figcaption className="text-xs text-copy">How every email ends</figcaption>
        <p className="mt-1 leading-relaxed wrap-break-word whitespace-pre-line">{`Best,\n${preview}`}</p>
      </figure>
      <form onSubmit={onSubmit} noValidate aria-label="Email signature" className="mt-3 space-y-3">
        {/* Unavailable until hydrated: text typed before then would show but not reach the form's state. */}
        <fieldset disabled={!hydrated} className="m-0 min-w-0 space-y-3 border-0 p-0">
          <div>
            <label htmlFor={`${id}-text`} className="text-sm font-semibold">
              Signature
            </label>
            <textarea
              id={`${id}-text`}
              value={text}
              rows={6}
              maxLength={SIGNATURE_MAX + 50}
              aria-invalid={problem ? true : undefined}
              aria-describedby={`${id}-hint`}
              onChange={(event) => setText(event.target.value)}
              className={`mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 py-2 text-base leading-relaxed ${problem ? "border-stop" : "border-ruling"}`}
            />
            <p id={`${id}-hint`} className="mt-1 text-xs text-copy">
              Plain text, one item per line. <code className="font-semibold">{SIGNATURE_PHONE_TOKEN}</code> is the company phone
              above{companyPhone ? "" : " (none is set, so that line is left out)"}.
              {saved.savedAt ? ` Last changed${saved.savedByName ? ` by ${saved.savedByName}` : ""}, ${formatEastern(saved.savedAt)}.` : ""}
            </p>
            {problem ? (
              <p role="alert" className="mt-1 text-sm font-semibold text-stop">
                {problem}
              </p>
            ) : null}
          </div>
          {confirmReset ? (
            <div role="group" aria-label="Put back the default signature?" className="rounded-panel border border-ruling bg-pad p-3">
              <p className="text-sm">
                Put back the default ({DEFAULT_SIGNATURE.split("\n").join(", ")})? What is saved now is replaced.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={reset} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
                  {busy ? "Putting back" : "Put back the default"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmReset(false)}
                  className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
                >
                  Keep it
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy || !changed} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
                {busy ? "Saving" : "Save signature"}
              </button>
              {text !== saved.text ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setText(saved.text);
                    setProblem(null);
                  }}
                  className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
                >
                  Undo changes
                </button>
              ) : null}
              {!saved.isDefault ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmReset(true)}
                  className="min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60"
                >
                  Put back the default
                </button>
              ) : null}
            </div>
          )}
        </fieldset>
      </form>
    </section>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as company-phone.tsx). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
