"use client";

import { startTransition, useId, useRef, useState } from "react";
import {
  createCallScriptAction,
  deleteCallScriptAction,
  moveCallScriptAction,
  updateCallScriptAction,
} from "@/app/actions/call-scripts";
import { useToast } from "@/components/workspace/toasts";
import {
  FIRST_CALL_LABEL,
  parseCallScriptInput,
  SCRIPT_ANSWER_MAX,
  SCRIPT_NAME_MAX,
  SCRIPT_OBJECTION_MAX,
  SCRIPT_OPENER_MAX,
  SCRIPT_QUESTION_MAX,
  SCRIPT_QUESTIONS_MAX,
  SCRIPT_OBJECTIONS_MAX,
  SCRIPT_STEP_CHOICES,
  type CallScriptView,
  type ScriptAppliesTo,
  type ScriptField,
} from "@/lib/call-scripts";
import { TRACK_KINDS, TRACK_LABELS } from "@/lib/follow-up";

/**
 * Settings → "Call scripts" (unit 3.11; docs/done/call-scripts.md rules 1
 * and 3). Admins only: the page shows it to admins, and every action checks
 * again on the server (`requireAdmin()`). Reps read scripts beside the dock
 * and on the record, never here.
 *
 * The list: each script's name, what it applies to and how many questions,
 * with Move up / Move down, Edit and Delete (which asks first). The editor:
 * name; "Applies to": first calls (the one default) or a follow-up step that
 * involves a call (the track's and the step's names; Nurture as 30 / 60 /
 * every 90 days); the opener; the questions (add, remove, reorder); the
 * objections as objection-and-answer pairs. Problems are said in plain words
 * under the field (`parseCallScriptInput`, the same check the server runs).
 */

type Draft = {
  name: string;
  applies: string;
  opener: string;
  questions: { key: string; id: string | null; text: string }[];
  objections: { key: string; objection: string; answer: string }[];
};

const INPUT = "mt-1 block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base";
const TEXTAREA = "mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 py-2 text-base leading-relaxed";
const SMALL_BUTTON = "min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

function appliesValue(appliesTo: ScriptAppliesTo): string {
  return appliesTo.kind === "first_call" ? "first_call" : `${appliesTo.trackKind}:${appliesTo.stepKey}`;
}

function appliesFrom(value: string): ScriptAppliesTo | null {
  if (value === "first_call") return { kind: "first_call" };
  const choice = SCRIPT_STEP_CHOICES.find((c) => `${c.trackKind}:${c.stepKey}` === value);
  return choice ? { kind: "step", trackKind: choice.trackKind, stepKey: choice.stepKey } : null;
}

let keySeed = 0;
const newKey = () => `k${++keySeed}`;

function draftOf(script: CallScriptView | null, defaultTaken: boolean): Draft {
  if (!script) {
    return {
      name: "",
      applies: defaultTaken ? "" : "first_call",
      opener: "",
      questions: [{ key: newKey(), id: null, text: "" }],
      objections: [],
    };
  }
  return {
    name: script.name,
    applies: appliesValue(script.appliesTo),
    opener: script.opener,
    questions: script.questions.map((q) => ({ key: newKey(), id: q.id, text: q.text })),
    objections: script.objections.map((o) => ({ key: newKey(), objection: o.objection, answer: o.answer })),
  };
}

function inputOf(draft: Draft) {
  return {
    name: draft.name,
    appliesTo: appliesFrom(draft.applies) ?? { kind: "none" },
    opener: draft.opener,
    questions: draft.questions.map((q) => ({ id: q.id, text: q.text })),
    objections: draft.objections.map((o) => ({ objection: o.objection, answer: o.answer })),
  };
}

export function CallScriptsCard({ initial }: { initial: CallScriptView[] }) {
  const id = useId();
  const toast = useToast();
  const [list, setList] = useState(initial);
  // null: no editor; "new": adding; an id: editing that script.
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const move = (script: CallScriptView, direction: "up" | "down") => {
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof moveCallScriptAction>>;
      try {
        result = await moveCallScriptAction(script.id, direction);
      } catch {
        result = { ok: false, error: "The order wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setList(result.data);
    });
  };

  const defaultScript = list.find((s) => s.appliesTo.kind === "first_call") ?? null;

  return (
    <section aria-labelledby={`${id}-title`} className="min-w-0 rounded-panel bg-sheet px-5 py-4 md:col-span-2" data-call-scripts-card>
      <h2 id={`${id}-title`} className="text-lg font-bold">
        Call scripts
      </h2>
      <p className="mt-1 max-w-[70ch] text-[0.9375rem] leading-relaxed text-copy">
        What reps see beside the JustCall dialer during a call, and under Script on the lead: an opener, questions to tick as they
        ask them, and answers to objections. A script is for one follow-up step with a call, or the default for first calls. A lead on a
        step with no script of its own gets the default. Only admins write and change them.
      </p>
      {defaultScript ? null : (
        <p className="mt-2 text-sm font-semibold" data-call-scripts-no-default>
          No default yet: leads without a track, and steps without a script, show no script until you add one for first calls.
        </p>
      )}

      <h3 className="mt-4 text-sm font-semibold text-copy">
        {list.length ? `${list.length} ${list.length === 1 ? "script" : "scripts"}` : "No scripts yet"}
      </h3>
      {list.length ? (
        <ol className="mt-1 divide-y divide-ruling border-y border-ruling" data-call-scripts-list>
          {list.map((script, index) =>
            editing === script.id ? (
              <li key={script.id} className="py-3">
                <ScriptEditor
                  script={script}
                  defaultTaken={defaultScript !== null && defaultScript.id !== script.id}
                  onCancel={() => setEditing(null)}
                  onSaved={(saved) => {
                    setList((l) => l.map((s) => (s.id === saved.id ? saved : s)));
                    setEditing(null);
                    toast({ message: `Saved the script “${saved.name}”.` });
                  }}
                />
              </li>
            ) : (
              <ScriptRow
                key={script.id}
                script={script}
                first={index === 0}
                last={index === list.length - 1}
                busy={busy}
                onMove={(direction) => move(script, direction)}
                onEdit={() => setEditing(script.id)}
                onDeleted={() => setList((l) => l.filter((s) => s.id !== script.id))}
              />
            ),
          )}
        </ol>
      ) : null}

      {editing === "new" ? (
        <div className="mt-4 rounded-panel border border-ruling p-3 sm:p-4">
          <h3 className="text-base font-bold">New script</h3>
          <ScriptEditor
            script={null}
            defaultTaken={defaultScript !== null}
            onCancel={() => setEditing(null)}
            onSaved={(saved) => {
              setList((l) => [...l, saved]);
              setEditing(null);
              toast({ message: `Added the script “${saved.name}”.` });
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setEditing("new")}
          disabled={editing !== null}
          className="mt-3 min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60"
        >
          Add a script
        </button>
      )}
    </section>
  );
}

function ScriptRow({
  script,
  first,
  last,
  busy,
  onMove,
  onEdit,
  onDeleted,
}: {
  script: CallScriptView;
  first: boolean;
  last: boolean;
  busy: boolean;
  onMove: (direction: "up" | "down") => void;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const remove = () => {
    setDeleting(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof deleteCallScriptAction>>;
      try {
        result = await deleteCallScriptAction(script.id);
      } catch {
        result = { ok: false, error: "The script wasn't deleted. Check your connection and try again." };
      }
      setDeleting(false);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      onDeleted();
      toast({ message: `Deleted the script “${script.name}”.` });
    });
  };

  const count = script.questions.length;
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between" data-call-script-row={script.name}>
      <div className="min-w-0">
        <p className="font-semibold wrap-break-word">{script.name}</p>
        <p className="text-sm text-copy wrap-break-word">
          {script.appliesToLabel} · {count === 0 ? "No questions" : `${count} ${count === 1 ? "question" : "questions"}`}
          {script.objections.length ? ` · ${script.objections.length} ${script.objections.length === 1 ? "objection" : "objections"}` : ""}
        </p>
      </div>
      {confirming ? (
        <div role="alertdialog" aria-label={`Delete ${script.name}?`} className="flex min-w-0 flex-col gap-2 sm:items-end">
          <p className="text-sm font-semibold">
            Delete “{script.name}”? Reps stop seeing it. Calls already ticked keep the questions as they were.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={remove} disabled={deleting} className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60">
              {deleting ? "Deleting" : "Delete"}
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={SMALL_BUTTON}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onMove("up")} disabled={busy || first} aria-label={`Move ${script.name} up`} className={SMALL_BUTTON}>
            Up
          </button>
          <button type="button" onClick={() => onMove("down")} disabled={busy || last} aria-label={`Move ${script.name} down`} className={SMALL_BUTTON}>
            Down
          </button>
          <button type="button" onClick={onEdit} aria-label={`Edit ${script.name}`} className={SMALL_BUTTON}>
            Edit
          </button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Delete ${script.name}`}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold text-stop hover:border-stop"
          >
            Delete
          </button>
        </div>
      )}
    </li>
  );
}

function ScriptEditor({
  script,
  defaultTaken,
  onCancel,
  onSaved,
}: {
  script: CallScriptView | null;
  /** Another script is already the default for first calls. */
  defaultTaken: boolean;
  onCancel: () => void;
  onSaved: (script: CallScriptView) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<Draft>(() => draftOf(script, defaultTaken));
  const [problem, setProblem] = useState<{ field: ScriptField; message: string } | null>(null);
  // The server's refusal (the step already has a script, not an admin, the connection).
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const moveQuestion = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= draft.questions.length) return;
    const next = [...draft.questions];
    [next[index], next[to]] = [next[to], next[index]];
    set({ questions: next });
  };

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = inputOf(draft);
    const parsed = parseCallScriptInput(input);
    if (!parsed.ok) {
      setProblem({ field: parsed.field, message: parsed.error });
      formRef.current?.querySelector<HTMLElement>(`[data-field="${parsed.field}"]`)?.focus();
      return;
    }
    setProblem(null);
    setRefused(null);
    setBusy(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof createCallScriptAction>>;
      try {
        result = script ? await updateCallScriptAction(script.id, input) : await createCallScriptAction(input);
      } catch {
        result = { ok: false, error: "The script wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setRefused(result.error);
        return;
      }
      onSaved(result.data);
    });
  }

  const error = (field: ScriptField) =>
    problem?.field === field ? (
      <p role="alert" className="mt-1 text-sm font-semibold text-stop">
        {problem.message}
      </p>
    ) : null;
  const border = (field: ScriptField) => (problem?.field === field ? "border-stop" : "border-ruling");

  return (
    <form ref={formRef} onSubmit={onSubmit} noValidate aria-label={script ? `Edit script ${script.name}` : "New script"} className="mt-2 space-y-4" data-call-script-editor>
      <div>
        <label htmlFor={`${id}-name`} className="text-sm font-semibold">
          Name
        </label>
        <input
          id={`${id}-name`}
          type="text"
          value={draft.name}
          maxLength={SCRIPT_NAME_MAX + 20}
          autoComplete="off"
          placeholder="First call"
          data-field="name"
          aria-invalid={problem?.field === "name" ? true : undefined}
          onChange={(event) => set({ name: event.target.value })}
          className={`${INPUT} sm:max-w-md ${border("name")}`}
        />
        {error("name")}
      </div>

      <div>
        <label htmlFor={`${id}-applies`} className="text-sm font-semibold">
          Applies to
        </label>
        <select
          id={`${id}-applies`}
          value={draft.applies}
          data-field="appliesTo"
          aria-invalid={problem?.field === "appliesTo" ? true : undefined}
          onChange={(event) => set({ applies: event.target.value })}
          className={`${INPUT} sm:max-w-md ${border("appliesTo")}`}
        >
          <option value="" disabled>
            Choose first calls or a step
          </option>
          <option value="first_call" disabled={defaultTaken}>
            {FIRST_CALL_LABEL}
            {defaultTaken ? " (another script is the default)" : ""}
          </option>
          {TRACK_KINDS.map((kind) => {
            const steps = SCRIPT_STEP_CHOICES.filter((c) => c.trackKind === kind);
            return steps.length ? (
              <optgroup key={kind} label={TRACK_LABELS[kind]}>
                {steps.map((c) => (
                  <option key={c.stepKey} value={`${c.trackKind}:${c.stepKey}`}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
            ) : null;
          })}
        </select>
        <p className="mt-1 text-sm text-copy">Only steps with a call are listed. Email steps have no script.</p>
        {error("appliesTo")}
      </div>

      <div>
        <label htmlFor={`${id}-opener`} className="text-sm font-semibold">
          Opener
        </label>
        <textarea
          id={`${id}-opener`}
          rows={4}
          value={draft.opener}
          maxLength={SCRIPT_OPENER_MAX + 100}
          data-field="opener"
          placeholder="Hi, this is … from ProperlyPR. I'm calling because …"
          onChange={(event) => set({ opener: event.target.value })}
          className={`${TEXTAREA} ${border("opener")}`}
        />
        {error("opener")}
      </div>

      <fieldset className="m-0 min-w-0 border-0 p-0" data-field="questions" tabIndex={-1}>
        <legend className="text-sm font-semibold">Questions to ask</legend>
        <p className="text-sm text-copy">Reps tick each one as they ask it. Up to {SCRIPT_QUESTIONS_MAX}.</p>
        <ol className="mt-2 flex flex-col gap-2">
          {draft.questions.map((q, index) => (
            <li key={q.key} className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center">
              <label className="sr-only" htmlFor={`${id}-q-${q.key}`}>
                Question {index + 1}
              </label>
              <input
                id={`${id}-q-${q.key}`}
                type="text"
                value={q.text}
                maxLength={SCRIPT_QUESTION_MAX + 20}
                autoComplete="off"
                placeholder={`Question ${index + 1}`}
                onChange={(event) => set({ questions: draft.questions.map((x) => (x.key === q.key ? { ...x, text: event.target.value } : x)) })}
                className={`block min-h-11 w-full min-w-0 rounded-chip border bg-sheet px-3 text-base ${border("questions")}`}
              />
              <span className="flex shrink-0 gap-1.5">
                <button type="button" onClick={() => moveQuestion(index, -1)} disabled={index === 0} aria-label={`Move question ${index + 1} up`} className={SMALL_BUTTON}>
                  Up
                </button>
                <button
                  type="button"
                  onClick={() => moveQuestion(index, 1)}
                  disabled={index === draft.questions.length - 1}
                  aria-label={`Move question ${index + 1} down`}
                  className={SMALL_BUTTON}
                >
                  Down
                </button>
                <button
                  type="button"
                  onClick={() => set({ questions: draft.questions.filter((x) => x.key !== q.key) })}
                  aria-label={`Remove question ${index + 1}`}
                  className={SMALL_BUTTON}
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ol>
        <button
          type="button"
          onClick={() => set({ questions: [...draft.questions, { key: newKey(), id: null, text: "" }] })}
          disabled={draft.questions.length >= SCRIPT_QUESTIONS_MAX}
          className={`${SMALL_BUTTON} mt-2`}
        >
          Add a question
        </button>
        {error("questions")}
      </fieldset>

      <fieldset className="m-0 min-w-0 border-0 p-0" data-field="objections" tabIndex={-1}>
        <legend className="text-sm font-semibold">Objections and answers</legend>
        <p className="text-sm text-copy">What they might say, and what to say back. Reps open each one when they need it.</p>
        <ol className="mt-2 flex flex-col gap-3">
          {draft.objections.map((o, index) => (
            <li key={o.key} className="min-w-0 rounded-panel border border-ruling p-3">
              <label htmlFor={`${id}-o-${o.key}`} className="text-sm font-semibold">
                Objection {index + 1}
              </label>
              <input
                id={`${id}-o-${o.key}`}
                type="text"
                value={o.objection}
                maxLength={SCRIPT_OBJECTION_MAX + 20}
                autoComplete="off"
                placeholder="We don't have the budget"
                onChange={(event) =>
                  set({ objections: draft.objections.map((x) => (x.key === o.key ? { ...x, objection: event.target.value } : x)) })
                }
                className={`${INPUT} ${border("objections")}`}
              />
              <label htmlFor={`${id}-a-${o.key}`} className="mt-2 block text-sm font-semibold">
                Answer
              </label>
              <textarea
                id={`${id}-a-${o.key}`}
                rows={3}
                value={o.answer}
                maxLength={SCRIPT_ANSWER_MAX + 100}
                onChange={(event) => set({ objections: draft.objections.map((x) => (x.key === o.key ? { ...x, answer: event.target.value } : x)) })}
                className={`${TEXTAREA} ${border("objections")}`}
              />
              <button
                type="button"
                onClick={() => set({ objections: draft.objections.filter((x) => x.key !== o.key) })}
                aria-label={`Remove objection ${index + 1}`}
                className={`${SMALL_BUTTON} mt-2`}
              >
                Remove
              </button>
            </li>
          ))}
        </ol>
        <button
          type="button"
          onClick={() => set({ objections: [...draft.objections, { key: newKey(), objection: "", answer: "" }] })}
          disabled={draft.objections.length >= SCRIPT_OBJECTIONS_MAX}
          className={`${SMALL_BUTTON} mt-2`}
        >
          Add an objection
        </button>
        {error("objections")}
      </fieldset>

      {refused ? (
        <p role="alert" className="text-sm font-semibold text-stop">
          {refused}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className="min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {busy ? "Saving" : script ? "Save script" : "Add script"}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={SMALL_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}
