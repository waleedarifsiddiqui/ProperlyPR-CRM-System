"use client";

import Link from "next/link";
import { startTransition, useId, useMemo, useState } from "react";
import {
  createWorkflowRuleAction,
  deleteWorkflowRuleAction,
  listWorkflowRuleRunsAction,
  moveWorkflowRuleAction,
  setWorkflowRuleEnabledAction,
  updateWorkflowRuleAction,
} from "@/app/actions/workflow-rules";
import { useToast } from "@/components/workspace/toasts";
import type { ActionResult } from "@/lib/lead-types";
import { isChoosableStatus, statusLabel } from "@/lib/statuses";
import { LEAD_STATUSES, type LeadStatus } from "@/lib/status-values";
import { formatEastern } from "@/lib/tasks";
import {
  describeAction,
  describeConditions,
  describeTrigger,
  describeWorkflowRule,
  namesFrom,
  parseWorkflowRuleInput,
  triggerLandsOnResting,
  WORKFLOW_ACTION_MAX,
  WORKFLOW_DUE_DAYS_MAX,
  WORKFLOW_MESSAGE_MAX,
  WORKFLOW_NAME_MAX,
  WORKFLOW_RUNS_SHOWN,
  WORKFLOW_STATES,
  WORKFLOW_TASK_TITLE_MAX,
  type WorkflowAction,
  type WorkflowConditions,
  type WorkflowNames,
  type WorkflowOptions,
  type WorkflowRuleView,
  type WorkflowRunView,
  type WorkflowTriggerKind,
} from "@/lib/workflow-rules";

/**
 * Settings → "Workflow rules" (unit 6.1; done rules docs/done/platform.md
 * 1-3). Admins only: the page renders it for admins, and every action calls
 * `requireAdmin()` again on the server. Each rule reads as "when … then …"
 * in plain English; it can be paused, edited, deleted (after a plain
 * confirmation) and moved up or down (rules run in list order). "Runs" shows
 * the rule's latest runs: when (US Eastern), which lead, what each action did.
 *
 * The editor: the trigger (status changed to X or any, assigned to a rep or
 * anyone, reopened), optional conditions (work tab, industry, state, tag),
 * and one to ten actions (notify, create a task, add a tag, remove a tag),
 * with the sentence the rule will read as under it. It checks as the admin
 * saves, with `parseWorkflowRuleInput`, the same check the server runs.
 */

const inputClass = "mt-1 block min-h-11 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-3 text-base";
const smallButton = "inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-60";

type Draft = {
  name: string;
  triggerKind: WorkflowTriggerKind;
  triggerValue: string;
  conditions: { workTab: string; industry: string; state: string; tagId: string };
  actions: DraftAction[];
};

/** An action in the editor: every field kept as text, so switching the kind loses nothing. */
type DraftAction = {
  key: number;
  kind: WorkflowAction["kind"];
  to: string;
  message: string;
  title: string;
  dueInDays: string;
  owner: string;
  time: string;
  tagId: string;
};

let nextKey = 1;

function blankAction(kind: WorkflowAction["kind"] = "notify"): DraftAction {
  return { key: nextKey++, kind, to: "rep", message: "", title: "", dueInDays: "1", owner: "rep", time: "", tagId: "" };
}

function draftFrom(rule: WorkflowRuleView | null): Draft {
  if (!rule) {
    return {
      name: "",
      triggerKind: "status_changed",
      triggerValue: "",
      conditions: { workTab: "", industry: "", state: "", tagId: "" },
      actions: [blankAction()],
    };
  }
  return {
    name: rule.name,
    triggerKind: rule.trigger.kind,
    triggerValue: rule.trigger.value ?? "",
    conditions: {
      workTab: rule.conditions.workTab ?? "",
      industry: rule.conditions.industry ?? "",
      state: rule.conditions.state ?? "",
      tagId: rule.conditions.tagId ?? "",
    },
    actions: rule.actions.map((a) => {
      const base = blankAction(a.kind);
      if (a.kind === "notify") return { ...base, to: a.to, message: a.message };
      if (a.kind === "task") return { ...base, title: a.title, dueInDays: String(a.dueInDays), owner: a.owner, time: a.time ?? "" };
      return { ...base, tagId: a.tagId };
    }),
  };
}

/** What the draft sends: only the fields of each action's kind. */
function inputFrom(draft: Draft) {
  const conditions: WorkflowConditions = {};
  if (draft.conditions.workTab.trim()) conditions.workTab = draft.conditions.workTab;
  if (draft.conditions.industry.trim()) conditions.industry = draft.conditions.industry;
  if (draft.conditions.state) conditions.state = draft.conditions.state;
  if (draft.conditions.tagId) conditions.tagId = draft.conditions.tagId;
  return {
    name: draft.name,
    trigger: { kind: draft.triggerKind, value: draft.triggerKind === "lead_reopened" ? null : draft.triggerValue || null },
    conditions,
    actions: draft.actions.map((a) => {
      if (a.kind === "notify") return { kind: a.kind, to: a.to, message: a.message };
      if (a.kind === "task") return { kind: a.kind, title: a.title, dueInDays: a.dueInDays, owner: a.owner, ...(a.time ? { time: a.time } : {}) };
      return { kind: a.kind, tagId: a.tagId };
    }),
  };
}

/** The draft's actions as they stand, for the preview only (never sent). */
function previewActions(draft: Draft): WorkflowAction[] {
  return draft.actions.map((a): WorkflowAction => {
    if (a.kind === "notify") return { kind: "notify", to: a.to, message: a.message.trim() || "…" };
    if (a.kind === "task") {
      const days = Number(a.dueInDays);
      return {
        kind: "task",
        title: a.title.trim() || "…",
        dueInDays: Number.isInteger(days) && days >= 0 ? days : 0,
        owner: a.owner,
        ...(a.time ? { time: a.time } : {}),
      };
    }
    return { kind: a.kind, tagId: a.tagId };
  });
}

export function WorkflowRulesCard({ initial, options }: { initial: WorkflowRuleView[]; options: WorkflowOptions }) {
  const id = useId();
  const toast = useToast();
  const [rules, setRules] = useState(initial);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const names = useMemo(() => namesFrom(options), [options]);

  function act(ruleId: string, work: () => Promise<ActionResult<WorkflowRuleView[]>>, done: string, failed: string) {
    setBusyId(ruleId);
    startTransition(async () => {
      let result: ActionResult<WorkflowRuleView[]>;
      try {
        result = await work();
      } catch {
        result = { ok: false, error: failed };
      }
      setBusyId(null);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      setRules(result.data);
      toast({ message: done });
    });
  }

  return (
    <section
      id="workflow-rules"
      aria-labelledby={`${id}-title`}
      className="min-w-0 scroll-mt-20 rounded-panel bg-sheet px-5 py-4 md:col-span-2"
      data-workflow-rules
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 id={`${id}-title`} className="text-lg font-bold">
          Workflow rules
        </h2>
        {editing === null ? (
          <button type="button" onClick={() => setEditing("new")} className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet">
            New rule
          </button>
        ) : null}
      </div>
      <p className="mt-1 max-w-[75ch] text-[0.9375rem] leading-relaxed text-copy">
        “When … then …” rules the CRM follows by itself. When a lead&apos;s status changes, it is assigned to a rep (by a person or the
        lead rotation) or it is reopened, each rule that matches runs once: it can notify someone in the bell, create a task on the
        lead, or add or remove a tag. Every action shows on the lead&apos;s timeline with the rule&apos;s name. Rules never change a
        status, a rep or do not call, and never send an email or a text. Rules run in the order listed.
      </p>

      {editing === "new" ? (
        <RuleEditor
          rule={null}
          options={options}
          names={names}
          onCancel={() => setEditing(null)}
          onSaved={(list, name) => {
            setRules(list);
            setEditing(null);
            toast({ message: `Created the rule “${name}”. It is on.` });
          }}
        />
      ) : null}

      <h3 className="mt-5 text-sm font-semibold text-copy">
        {rules.length ? `${rules.length} ${rules.length === 1 ? "rule" : "rules"}` : "No rules yet. Press New rule to make the first."}
      </h3>
      {rules.length ? (
        <ol className="mt-1 divide-y divide-ruling border-y border-ruling" data-workflow-rule-list>
          {rules.map((rule, index) =>
            editing === rule.id ? (
              <li key={rule.id} className="py-3">
                <RuleEditor
                  rule={rule}
                  options={options}
                  names={names}
                  onCancel={() => setEditing(null)}
                  onSaved={(list, name) => {
                    setRules(list);
                    setEditing(null);
                    toast({ message: `Saved the rule “${name}”.` });
                  }}
                />
              </li>
            ) : (
              <RuleRow
                key={rule.id}
                rule={rule}
                names={names}
                first={index === 0}
                last={index === rules.length - 1}
                busy={busyId !== null}
                editingOther={editing !== null}
                onEdit={() => setEditing(rule.id)}
                onToggle={() =>
                  act(
                    rule.id,
                    () => setWorkflowRuleEnabledAction(rule.id, !rule.enabled),
                    rule.enabled ? `Paused “${rule.name}”. It won't run until you turn it back on.` : `“${rule.name}” is on.`,
                    "The rule wasn't changed. Check your connection and try again.",
                  )
                }
                onMove={(direction) =>
                  act(rule.id, () => moveWorkflowRuleAction(rule.id, direction), `Moved “${rule.name}” ${direction}.`, "The rule wasn't moved. Check your connection and try again.")
                }
                onDelete={() =>
                  act(rule.id, () => deleteWorkflowRuleAction(rule.id), `Deleted “${rule.name}”.`, "The rule wasn't deleted. Check your connection and try again.")
                }
              />
            ),
          )}
        </ol>
      ) : null}
    </section>
  );
}

function RuleRow({
  rule,
  names,
  first,
  last,
  busy,
  editingOther,
  onEdit,
  onToggle,
  onMove,
  onDelete,
}: {
  rule: WorkflowRuleView;
  names: WorkflowNames;
  first: boolean;
  last: boolean;
  busy: boolean;
  editingOther: boolean;
  onEdit: () => void;
  onToggle: () => void;
  onMove: (direction: "up" | "down") => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const conditions = describeConditions(rule.conditions, names);
  return (
    <li className="min-w-0 py-3" data-workflow-rule={rule.name} data-enabled={rule.enabled ? "true" : "false"}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold wrap-break-word">
            {rule.name}{" "}
            {rule.enabled ? null : <span className="ml-1 rounded-chip border border-ruling px-1.5 text-xs font-semibold text-copy">Paused</span>}
          </p>
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-sm">
            <dt className="font-semibold text-copy">When</dt>
            <dd className="wrap-break-word">
              {describeTrigger(rule.trigger, names).replace(/^When /, "")}
              {conditions.length ? ` and ${conditions.join(" and ")}` : ""}
            </dd>
            <dt className="font-semibold text-copy">Then</dt>
            <dd className="wrap-break-word">
              <ul className="list-disc pl-4">
                {rule.actions.map((a, i) => {
                  const text = describeAction(a, names);
                  return <li key={i}>{text.charAt(0).toUpperCase() + text.slice(1)}</li>;
                })}
              </ul>
            </dd>
          </dl>
          <p className="mt-1 text-sm text-copy">
            {rule.runCount === 0
              ? "Hasn't run yet."
              : `Ran ${rule.runCount} ${rule.runCount === 1 ? "time" : "times"}${rule.lastRunAt ? `, last ${formatEastern(rule.lastRunAt)}` : ""}.`}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={rule.enabled}
          aria-label={`${rule.name}: ${rule.enabled ? "on" : "paused"}`}
          onClick={onToggle}
          disabled={busy}
          className={`inline-flex min-h-10 shrink-0 items-center gap-2 self-start rounded-chip border px-3 text-sm font-semibold disabled:opacity-60 ${
            rule.enabled ? "border-carbon bg-carbon text-sheet" : "border-ruling bg-sheet text-copy hover:border-copy"
          }`}
        >
          <span aria-hidden className={`inline-block size-2.5 rounded-full ${rule.enabled ? "bg-sheet" : "border border-copy"}`} />
          {rule.enabled ? "On" : "Paused"}
        </button>
      </div>

      {confirming ? (
        <div role="alertdialog" aria-label={`Delete ${rule.name}?`} className="mt-2 flex min-w-0 flex-col gap-2">
          <p className="text-sm font-semibold">
            Delete “{rule.name}”? It stops running and its run log goes. What it already did on leads stays.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={onDelete} disabled={busy} className="min-h-10 rounded-chip bg-stop px-3 text-sm font-semibold text-sheet disabled:opacity-60">
              Delete rule
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={smallButton}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" onClick={onEdit} disabled={busy || editingOther} className={smallButton}>
            Edit
          </button>
          <button type="button" onClick={() => onMove("up")} disabled={busy || first} className={smallButton} aria-label={`Move ${rule.name} up`}>
            Move up
          </button>
          <button type="button" onClick={() => onMove("down")} disabled={busy || last} className={smallButton} aria-label={`Move ${rule.name} down`}>
            Move down
          </button>
          <button type="button" onClick={() => setConfirming(true)} disabled={busy} className={smallButton}>
            Delete
          </button>
        </div>
      )}
      <RunsDisclosure rule={rule} />
    </li>
  );
}

function RunsDisclosure({ rule }: { rule: WorkflowRuleView }) {
  const [runs, setRuns] = useState<WorkflowRunView[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  function load() {
    setLoading(true);
    setProblem(null);
    startTransition(async () => {
      let result: ActionResult<WorkflowRunView[]>;
      try {
        result = await listWorkflowRuleRunsAction(rule.id);
      } catch {
        result = { ok: false, error: "The runs couldn't be loaded. Check your connection and try again." };
      }
      setLoading(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      setRuns(result.data);
    });
  }

  return (
    <details
      className="mt-2 min-w-0"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open) load();
      }}
    >
      <summary className="inline-flex min-h-10 cursor-pointer items-center text-sm font-semibold underline-offset-2 hover:underline">
        Runs{rule.runCount ? ` (${rule.runCount})` : ""}
      </summary>
      <div className="mt-1" aria-live="polite">
        {loading && !runs ? <p className="text-sm text-copy">Loading…</p> : null}
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-stop">
            {problem}
          </p>
        ) : null}
        {runs && runs.length === 0 ? <p className="text-sm text-copy">It hasn&apos;t run yet.</p> : null}
        {runs && runs.length ? (
          <>
            <p className="text-sm text-copy">{runs.length === WORKFLOW_RUNS_SHOWN ? `The latest ${WORKFLOW_RUNS_SHOWN} runs.` : "Every run so far."}</p>
            <ul className="mt-1 divide-y divide-ruling rounded-panel border border-ruling" data-workflow-runs>
              {runs.map((run) => (
                <li key={run.id} className="min-w-0 px-3 py-2 text-sm">
                  <p className="wrap-break-word">
                    <span className="font-semibold">{formatEastern(run.at)}</span> ·{" "}
                    {run.inTrash ? (
                      <span>{run.leadName} (in Trash)</span>
                    ) : (
                      <Link href={`/organizations/${run.organizationId}`} className="font-semibold underline underline-offset-2">
                        {run.leadName}
                      </Link>
                    )}
                  </p>
                  <ul className="mt-0.5 list-disc pl-4 text-copy">
                    {run.actions.length ? (
                      run.actions.map((a, i) => (
                        <li key={i} className={`wrap-break-word ${a.done ? "" : "italic"}`}>
                          {a.text}
                        </li>
                      ))
                    ) : (
                      <li>Nothing was done.</li>
                    )}
                  </ul>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </details>
  );
}

function RuleEditor({
  rule,
  options,
  names,
  onCancel,
  onSaved,
}: {
  rule: WorkflowRuleView | null;
  options: WorkflowOptions;
  names: WorkflowNames;
  onCancel: () => void;
  onSaved: (list: WorkflowRuleView[], name: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(rule));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = inputFrom(draft);
  const parsed = parseWorkflowRuleInput(input);
  // The sentence from what is typed so far: a half-filled action still reads, with "…" for what is missing.
  const preview = describeWorkflowRule(
    parsed.ok ? parsed.rule : { trigger: { kind: draft.triggerKind, value: input.trigger.value }, conditions: input.conditions, actions: previewActions(draft) },
    { person: names.person, tag: (tagId) => (tagId ? names.tag(tagId) : "…") },
  );
  const statuses = LEAD_STATUSES.filter((s) => isChoosableStatus(s) || s === draft.triggerValue);

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setCondition = (patch: Partial<Draft["conditions"]>) => setDraft((d) => ({ ...d, conditions: { ...d.conditions, ...patch } }));
  const setAction = (key: number, patch: Partial<DraftAction>) =>
    setDraft((d) => ({ ...d, actions: d.actions.map((a) => (a.key === key ? { ...a, ...patch } : a)) }));

  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    setProblem(null);
    setBusy(true);
    startTransition(async () => {
      let result: ActionResult<WorkflowRuleView[]>;
      try {
        result = rule ? await updateWorkflowRuleAction(rule.id, input) : await createWorkflowRuleAction(input);
      } catch {
        result = { ok: false, error: "The rule wasn't saved. Check your connection and try again." };
      }
      setBusy(false);
      if (!result.ok) {
        setProblem(result.error);
        return;
      }
      onSaved(result.data, parsed.rule.name);
    });
  }

  const personOptions = (
    <>
      <option value="rep">The lead&apos;s rep</option>
      {options.people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
          {p.role === "admin" ? " (admin)" : ""}
        </option>
      ))}
    </>
  );

  return (
    <form
      onSubmit={save}
      noValidate
      aria-label={rule ? `Edit rule ${rule.name}` : "New workflow rule"}
      className="mt-3 min-w-0 space-y-4 rounded-panel border border-ruling px-3 py-3 sm:px-4"
      data-workflow-editor
    >
      <div>
        <label htmlFor={`${id}-name`} className="text-sm font-semibold">
          Rule name
        </label>
        <input
          id={`${id}-name`}
          type="text"
          value={draft.name}
          maxLength={WORKFLOW_NAME_MAX + 20}
          autoComplete="off"
          placeholder="Hot interested leads"
          onChange={(e) => set({ name: e.target.value })}
          className={`${inputClass} sm:max-w-md`}
        />
      </div>

      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="text-sm font-bold">When</legend>
        <div className="mt-1 grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor={`${id}-trigger`} className="text-sm font-semibold">
              This happens
            </label>
            <select
              id={`${id}-trigger`}
              value={draft.triggerKind}
              onChange={(e) => set({ triggerKind: e.target.value as WorkflowTriggerKind, triggerValue: "" })}
              className={inputClass}
            >
              <option value="status_changed">The lead&apos;s status changes</option>
              <option value="rep_assigned">The lead is assigned to a rep</option>
              <option value="lead_reopened">The lead is reopened</option>
            </select>
          </div>
          {draft.triggerKind === "status_changed" ? (
            <div className="min-w-0">
              <label htmlFor={`${id}-trigger-value`} className="text-sm font-semibold">
                To
              </label>
              <select id={`${id}-trigger-value`} value={draft.triggerValue} onChange={(e) => set({ triggerValue: e.target.value })} className={inputClass}>
                <option value="">Any status</option>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {statusLabel(s)}
                  </option>
                ))}
              </select>
            </div>
          ) : draft.triggerKind === "rep_assigned" ? (
            <div className="min-w-0">
              <label htmlFor={`${id}-trigger-value`} className="text-sm font-semibold">
                Assigned to
              </label>
              <select id={`${id}-trigger-value`} value={draft.triggerValue} onChange={(e) => set({ triggerValue: e.target.value })} className={inputClass}>
                <option value="">Anyone</option>
                {options.people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.role === "admin" ? " (admin)" : ""}
                  </option>
                ))}
                {draft.triggerValue && !names.person(draft.triggerValue) ? <option value={draft.triggerValue}>A removed person</option> : null}
              </select>
            </div>
          ) : (
            <p className="min-w-0 self-end text-sm text-copy sm:pb-2">
              Back from Trash, or moved out of Closed for now or Nurture to another status.
            </p>
          )}
        </div>
      </fieldset>

      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="text-sm font-bold">Only if (optional)</legend>
        <p className="text-sm text-copy">Leave a box empty to ignore it. Every box you fill must match.</p>
        <div className="mt-1 grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor={`${id}-worktab`} className="text-sm font-semibold">
              Work tab is
            </label>
            <input
              id={`${id}-worktab`}
              type="text"
              list={`${id}-worktabs`}
              value={draft.conditions.workTab}
              autoComplete="off"
              onChange={(e) => setCondition({ workTab: e.target.value })}
              className={inputClass}
            />
            <datalist id={`${id}-worktabs`}>
              {options.workTabs.map((w) => (
                <option key={w} value={w} />
              ))}
            </datalist>
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-industry`} className="text-sm font-semibold">
              Industry is
            </label>
            <input
              id={`${id}-industry`}
              type="text"
              list={`${id}-industries`}
              value={draft.conditions.industry}
              autoComplete="off"
              onChange={(e) => setCondition({ industry: e.target.value })}
              className={inputClass}
            />
            <datalist id={`${id}-industries`}>
              {options.industries.map((w) => (
                <option key={w} value={w} />
              ))}
            </datalist>
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-state`} className="text-sm font-semibold">
              State is
            </label>
            <select id={`${id}-state`} value={draft.conditions.state} onChange={(e) => setCondition({ state: e.target.value })} className={inputClass}>
              <option value="">Any state</option>
              {WORKFLOW_STATES.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-tag`} className="text-sm font-semibold">
              Has tag
            </label>
            <select id={`${id}-tag`} value={draft.conditions.tagId} onChange={(e) => setCondition({ tagId: e.target.value })} className={inputClass}>
              <option value="">Any tags</option>
              {options.tags.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
              {draft.conditions.tagId && !names.tag(draft.conditions.tagId) ? <option value={draft.conditions.tagId}>A deleted tag</option> : null}
            </select>
          </div>
        </div>
      </fieldset>

      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="text-sm font-bold">Then</legend>
        <ol className="mt-1 space-y-3">
          {draft.actions.map((a, index) => (
            <li key={a.key} className="min-w-0 rounded-panel border border-ruling px-3 py-3" data-workflow-action={index + 1}>
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div className="min-w-0 flex-1 sm:max-w-xs">
                  <label htmlFor={`${id}-a${a.key}-kind`} className="text-sm font-semibold">
                    Action {index + 1}
                  </label>
                  <select
                    id={`${id}-a${a.key}-kind`}
                    value={a.kind}
                    onChange={(e) => setAction(a.key, { kind: e.target.value as WorkflowAction["kind"] })}
                    className={inputClass}
                  >
                    <option value="notify">Notify in the bell</option>
                    <option value="task">Create a task</option>
                    <option value="add_tag">Add a tag</option>
                    <option value="remove_tag">Remove a tag</option>
                  </select>
                </div>
                {draft.actions.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, actions: d.actions.filter((x) => x.key !== a.key) }))}
                    className={smallButton}
                    aria-label={`Remove action ${index + 1}`}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
              {a.kind === "notify" ? (
                <div className="mt-2 grid min-w-0 gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor={`${id}-a${a.key}-to`} className="text-sm font-semibold">
                      Who
                    </label>
                    <select id={`${id}-a${a.key}-to`} value={a.to} onChange={(e) => setAction(a.key, { to: e.target.value })} className={inputClass}>
                      {personOptions}
                      {a.to !== "rep" && !names.person(a.to) ? <option value={a.to}>A removed person</option> : null}
                    </select>
                  </div>
                  <div className="min-w-0 sm:col-span-2">
                    <label htmlFor={`${id}-a${a.key}-message`} className="text-sm font-semibold">
                      Message
                    </label>
                    <input
                      id={`${id}-a${a.key}-message`}
                      type="text"
                      value={a.message}
                      maxLength={WORKFLOW_MESSAGE_MAX + 20}
                      autoComplete="off"
                      placeholder="Call within the hour"
                      onChange={(e) => setAction(a.key, { message: e.target.value })}
                      className={inputClass}
                    />
                  </div>
                </div>
              ) : a.kind === "task" ? (
                <div className="mt-2 grid min-w-0 gap-3 sm:grid-cols-2">
                  <div className="min-w-0 sm:col-span-2">
                    <label htmlFor={`${id}-a${a.key}-title`} className="text-sm font-semibold">
                      Task title
                    </label>
                    <input
                      id={`${id}-a${a.key}-title`}
                      type="text"
                      value={a.title}
                      maxLength={WORKFLOW_TASK_TITLE_MAX + 20}
                      autoComplete="off"
                      placeholder="Send the proposal"
                      onChange={(e) => setAction(a.key, { title: e.target.value })}
                      className={inputClass}
                    />
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`${id}-a${a.key}-owner`} className="text-sm font-semibold">
                      For
                    </label>
                    <select id={`${id}-a${a.key}-owner`} value={a.owner} onChange={(e) => setAction(a.key, { owner: e.target.value })} className={inputClass}>
                      {personOptions}
                      {a.owner !== "rep" && !names.person(a.owner) ? <option value={a.owner}>A removed person</option> : null}
                    </select>
                  </div>
                  <div className="grid min-w-0 grid-cols-2 gap-3">
                    <div className="min-w-0">
                      <label htmlFor={`${id}-a${a.key}-days`} className="text-sm font-semibold">
                        Due in (business days)
                      </label>
                      <input
                        id={`${id}-a${a.key}-days`}
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={WORKFLOW_DUE_DAYS_MAX}
                        step={1}
                        value={a.dueInDays}
                        onChange={(e) => setAction(a.key, { dueInDays: e.target.value })}
                        className={inputClass}
                      />
                    </div>
                    <div className="min-w-0">
                      <label htmlFor={`${id}-a${a.key}-time`} className="text-sm font-semibold">
                        Time (ET)
                      </label>
                      <input
                        id={`${id}-a${a.key}-time`}
                        type="time"
                        value={a.time}
                        onChange={(e) => setAction(a.key, { time: e.target.value })}
                        className={inputClass}
                      />
                    </div>
                  </div>
                  <p className="text-sm text-copy sm:col-span-2">
                    Business days are Monday to Friday, US Eastern. With no time, it is due at the first follow-up time on Settings.
                  </p>
                  {triggerLandsOnResting({ kind: draft.triggerKind, value: draft.triggerValue || null }) ? (
                    <p role="note" className="text-sm font-semibold text-stop sm:col-span-2" data-workflow-resting-warning>
                      Leads in {statusLabel(draft.triggerValue as LeadStatus)} are left off Today and the bell, so this task will only show on
                      the lead&apos;s record.
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="mt-2 min-w-0 sm:max-w-xs">
                  <label htmlFor={`${id}-a${a.key}-tag`} className="text-sm font-semibold">
                    Tag
                  </label>
                  <select id={`${id}-a${a.key}-tag`} value={a.tagId} onChange={(e) => setAction(a.key, { tagId: e.target.value })} className={inputClass}>
                    <option value="">Choose a tag</option>
                    {options.tags.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                    {a.tagId && !names.tag(a.tagId) ? <option value={a.tagId}>A deleted tag</option> : null}
                  </select>
                  {options.tags.length === 0 ? <p className="mt-1 text-sm text-copy">No tags yet: create them in the Tags card on this page.</p> : null}
                </div>
              )}
            </li>
          ))}
        </ol>
        {draft.actions.length < WORKFLOW_ACTION_MAX ? (
          <button type="button" onClick={() => setDraft((d) => ({ ...d, actions: [...d.actions, blankAction()] }))} className={`${smallButton} mt-2`}>
            Add another action
          </button>
        ) : null}
      </fieldset>

      <div className="rounded-panel bg-wash px-3 py-2">
        <p className="text-sm font-semibold text-copy">This rule reads</p>
        <p className="mt-0.5 text-[0.9375rem] wrap-break-word" data-workflow-preview aria-live="polite">
          {preview}
        </p>
      </div>

      {problem ? (
        <p role="alert" className="text-sm font-semibold text-stop">
          {problem}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className="min-h-10 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60">
          {busy ? "Saving" : rule ? "Save rule" : "Create rule"}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={smallButton}>
          Cancel
        </button>
      </div>
    </form>
  );
}
