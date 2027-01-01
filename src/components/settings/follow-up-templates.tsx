"use client";

import { startTransition, useId, useRef, useState } from "react";
import { resetFollowUpTemplateAction, saveFollowUpTemplateAction } from "@/app/actions/email-templates";
import { useToast } from "@/components/workspace/toasts";
import { BODY_MAX, SUBJECT_MAX } from "@/lib/email";
import { PLACEHOLDER_NAMES, PLACEHOLDERS, parseTemplateInput, type TemplateView } from "@/lib/email-templates";
import { formatEastern } from "@/lib/tasks";

/**
 * Settings → "Follow-up email templates" (unit 3.7a-2; done rule
 * follow-up.md 7: "a template for that step, editable by admins on
 * Settings"; 9a: "Templates remain as the fallback and stay editable by
 * admins"). Admins only: the page decides, and the actions check again.
 * Unit 5.2 adds no templates and no snippets (inbox-templates.md 6); these
 * stay as the AI drafts' fallback.
 *
 * One row per template, folded: its name, which follow-up steps use it, and
 * whether it is the default or who changed it. Unfolded: the subject and the
 * message, with the placeholders beside them (what each becomes; Insert puts
 * it where the cursor was), Save, and "Put back the default" (asks first).
 * The next compose panel opened from that step uses the saved text.
 */
export function FollowUpTemplatesCard({ initial }: { initial: TemplateView[] }) {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4 md:col-span-2" data-follow-up-templates>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Follow-up email templates
      </h2>
      <p className="mt-1 max-w-[70ch] text-[0.9375rem] leading-relaxed text-copy">
        What a follow-up step&apos;s email starts as when the AI hasn&apos;t drafted it (AI drafting isn&apos;t set up, there was
        nothing to draft from, or the draft failed), or when the rep picks the template. The rep reads and edits it before
        sending; the CRM never sends one by itself. Placeholders are filled from the lead and the company phone. End a
        template at its closing (&ldquo;Best,&rdquo;): every email gets Hunza Khan&apos;s signature (Email signature) under it
        when it is sent, never the rep&apos;s name.
      </p>
      <ul className="mt-3 divide-y divide-ruling border-y border-ruling">
        {initial.map((template) => (
          <li key={template.key}>
            <TemplateRow initial={template} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function savedLine(template: TemplateView): string {
  if (template.isDefault && !template.updatedAt) return "The default text.";
  const who = template.updatedByName ? ` by ${template.updatedByName}` : "";
  const when = template.updatedAt ? `, ${formatEastern(template.updatedAt)}` : "";
  return template.isDefault ? `The default text (put back${who}${when}).` : `Changed${who}${when}.`;
}

function TemplateRow({ initial }: { initial: TemplateView }) {
  const id = useId();
  const toast = useToast();
  const [saved, setSaved] = useState(initial);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.body);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: "subject" | "body"; message: string } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // Where Insert puts a placeholder: the field the cursor was last in (the message by default).
  const lastField = useRef<"subject" | "body">("body");
  const changed = subject !== saved.subject || body !== saved.body;

  function applySaved(view: TemplateView) {
    setSaved(view);
    setSubject(view.subject);
    setBody(view.body);
  }

  function insert(token: string) {
    const field = lastField.current === "subject" ? subjectRef.current : bodyRef.current;
    if (!field) return;
    const value = field.value;
    const start = field.selectionStart ?? value.length;
    const end = field.selectionEnd ?? value.length;
    const next = value.slice(0, start) + token + value.slice(end);
    if (lastField.current === "subject") setSubject(next);
    else setBody(next);
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(start + token.length, start + token.length);
    });
  }

  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseTemplateInput({ subject, body });
    if (!parsed.ok) {
      setProblem({ field: parsed.field, message: parsed.error });
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveFollowUpTemplateAction>>;
      try {
        result = await saveFollowUpTemplateAction(saved.key, parsed.template);
      } catch {
        result = { ok: false, error: "The template wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      applySaved(result.data);
      toast({ message: `Saved the template “${result.data.name}”.` });
    });
  }

  function reset() {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof resetFollowUpTemplateAction>>;
      try {
        result = await resetFollowUpTemplateAction(saved.key);
      } catch {
        result = { ok: false, error: "The template wasn't put back. Check your connection and try again." };
      }
      setBusy(false);
      setConfirmReset(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setProblem(null);
      applySaved(result.data);
      toast({ message: `Put back the default text of “${result.data.name}”.` });
    });
  }

  const field = (name: "subject" | "body") =>
    `mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${problem?.field === name ? "border-stop" : "border-ruling"}`;

  return (
    <details className="group" data-template={saved.key}>
      <summary className="flex min-h-11 cursor-pointer list-none items-start gap-3 py-3 [&::-webkit-details-marker]:hidden">
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className="mt-1 size-4 shrink-0 transition-transform group-open:rotate-90"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
        >
          <path d="m6 3.5 4.5 4.5L6 12.5" />
        </svg>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold wrap-break-word">{saved.name}</span>
          <span className="block text-sm wrap-break-word text-copy">{saved.usedFor}</span>
          <span className="block text-xs text-copy" data-template-saved>
            {savedLine(saved)}
          </span>
        </span>
      </summary>

      <form onSubmit={save} noValidate aria-label={`Template: ${saved.name}`} className="grid gap-4 pb-4 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0 space-y-3">
          {problem ? (
            <p role="alert" className="text-sm font-semibold text-stop">
              {problem.message}
            </p>
          ) : null}
          <div>
            <label htmlFor={`${id}-subject`} className="text-sm font-semibold">
              Subject
            </label>
            <input
              id={`${id}-subject`}
              ref={subjectRef}
              value={subject}
              maxLength={SUBJECT_MAX}
              autoComplete="off"
              aria-invalid={problem?.field === "subject" ? true : undefined}
              onFocus={() => {
                lastField.current = "subject";
              }}
              onChange={(event) => setSubject(event.target.value)}
              className={`${field("subject")} min-h-11`}
            />
          </div>
          <div>
            <label htmlFor={`${id}-body`} className="text-sm font-semibold">
              Message
            </label>
            <textarea
              id={`${id}-body`}
              ref={bodyRef}
              value={body}
              rows={14}
              maxLength={BODY_MAX}
              aria-invalid={problem?.field === "body" ? true : undefined}
              onFocus={() => {
                lastField.current = "body";
              }}
              onChange={(event) => setBody(event.target.value)}
              className={`${field("body")} py-2 leading-relaxed`}
            />
          </div>
          {confirmReset ? (
            <div role="group" aria-label="Put back the default?" className="rounded-panel border border-ruling bg-pad p-3">
              <p className="text-sm">Put back the text this template shipped with? What is saved now is replaced.</p>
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
                {busy ? "Saving" : "Save template"}
              </button>
              {changed ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setSubject(saved.subject);
                    setBody(saved.body);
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
        </div>

        <aside aria-label="Placeholders" className="min-w-0 self-start rounded-panel bg-pad p-3" data-template-placeholders>
          <h3 className="text-sm font-semibold">Placeholders</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-copy">
            The compose panel fills these in. One it has no value for stays in the text, and the rep must replace it before Send.
          </p>
          <ul className="mt-2 space-y-2">
            {PLACEHOLDER_NAMES.map((name) => {
              const p = PLACEHOLDERS[name];
              return (
                <li key={name} className="flex items-start justify-between gap-2">
                  <span className="min-w-0">
                    <code className="block text-sm font-semibold wrap-break-word">{p.token}</code>
                    <span className="block text-xs text-copy">{p.source}</span>
                  </span>
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insert(p.token)}
                    aria-label={`Insert ${p.token} (${p.label})`}
                    className="inline-flex min-h-9 shrink-0 items-center rounded-chip border border-ruling bg-sheet px-2.5 text-xs font-semibold hover:border-copy"
                  >
                    Insert
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>
      </form>
    </details>
  );
}
