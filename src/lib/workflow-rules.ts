import { formatTimeOfDay, parseTimeOfDay, timeInputValue } from "./follow-up";
import { STATE_NAMES } from "./lead-zone";
import { isUuid } from "./lead-query";
import { isChoosableStatus, isLeadStatus, RESTING_STATUSES, statusLabel } from "./statuses";
import type { LeadStatus } from "./status-values";
import type { TagChip } from "./tags";
import type {
  WorkflowAction,
  WorkflowActionDone,
  WorkflowConditions,
  WorkflowPerson,
  WorkflowTriggerKind,
} from "./workflow-rule-types";

export type {
  WorkflowAction,
  WorkflowActionDone,
  WorkflowConditions,
  WorkflowNotifyAction,
  WorkflowPerson,
  WorkflowTagAction,
  WorkflowTaskAction,
  WorkflowTriggerKind,
} from "./workflow-rule-types";

/**
 * Unit 6.1, workflow rules (done rules docs/done/platform.md 1-3): the
 * checks, the plain-English sentences and the matching, pure and safe in the
 * browser. The Settings card (src/components/settings/workflow-rules.tsx)
 * checks as the admin types; the server (src/server/workflow-rules.ts) checks
 * the same rules again on every save, and the engine there uses
 * `ruleTriggerMatches` and `conditionsMatch` for every change.
 *
 * Rule 2: the only actions are a bell notification, a task and adding or
 * removing a tag. There is no action that changes the status, the rep or do
 * not call, or sends an email or a text, and `parseWorkflowRuleInput` refuses
 * any other kind.
 */

export const WORKFLOW_TRIGGER_KINDS: readonly WorkflowTriggerKind[] = ["status_changed", "rep_assigned", "lead_reopened"];
export const WORKFLOW_ACTION_KINDS: readonly WorkflowAction["kind"][] = ["notify", "task", "add_tag", "remove_tag"];

export const WORKFLOW_NAME_MAX = 80;
export const WORKFLOW_MESSAGE_MAX = 300;
export const WORKFLOW_TASK_TITLE_MAX = 120;
export const WORKFLOW_DUE_DAYS_MAX = 60;
/** Most actions one rule may have (the database's CHECK says the same). */
export const WORKFLOW_ACTION_MAX = 10;
export const WORKFLOW_CONDITION_TEXT_MAX = 100;
/** Runs the Settings card shows per rule. */
export const WORKFLOW_RUNS_SHOWN = 20;

/** Who a rule's timeline rows and notifications name as the author. */
export const WORKFLOW_ACTOR_LABEL = "Workflow rules";

/**
 * Statuses a lead is "reopened" from when it moves to another status (besides
 * coming back from Trash). Do not call is never reopened by a status change:
 * only an admin clears it (unit 1.7).
 */
export const REOPEN_FROM_STATUSES: ReadonlySet<LeadStatus> = new Set<LeadStatus>(["closed_for_now", "nurture"]);

/** A status change that reopens the lead: out of Closed for now or Nurture, into anything but those and Do not call. */
export function isReopen(from: LeadStatus, to: LeadStatus): boolean {
  return REOPEN_FROM_STATUSES.has(from) && !REOPEN_FROM_STATUSES.has(to) && to !== "do_not_call";
}

/**
 * Statuses whose leads' tasks Today and the bell leave out (staging's
 * `RESTING_STATUSES`, units 3.7a-1 and 4.1b: Closed for now and Won). A
 * rule's task on such a lead is saved and shows on the lead's record, but
 * not on Today or in the bell; the editor warns when a rule's trigger is
 * one of them and it has a task action.
 */
export function triggerLandsOnResting(trigger: WorkflowTrigger): boolean {
  return trigger.kind === "status_changed" && trigger.value !== null && (RESTING_STATUSES as readonly string[]).includes(trigger.value);
}

export interface WorkflowTrigger {
  kind: WorkflowTriggerKind;
  /** A status (`status_changed`) or a user id (`rep_assigned`); null is "any". Always null for `lead_reopened`. */
  value: string | null;
}

/** A rule as the editor sends it and the server saves it. */
export interface WorkflowRuleInput {
  name: string;
  trigger: WorkflowTrigger;
  conditions: WorkflowConditions;
  actions: WorkflowAction[];
}

/** A rule on the Settings card. */
export interface WorkflowRuleView extends WorkflowRuleInput {
  id: string;
  enabled: boolean;
  position: number;
  /** ISO instant of the last save. */
  updatedAt: string;
  updatedByName: string | null;
  /** How many times it has run, ever. */
  runCount: number;
  /** ISO instant of its latest run, or null. */
  lastRunAt: string | null;
}

/** One run in a rule's "Runs" list. */
export interface WorkflowRunView {
  id: string;
  /** ISO instant. */
  at: string;
  leadId: string;
  organizationId: string;
  leadName: string;
  inTrash: boolean;
  actions: WorkflowActionDone[];
}

export interface WorkflowPersonOption {
  id: string;
  name: string;
  role: "admin" | "rep";
}

/** What the editor offers. */
export interface WorkflowOptions {
  people: WorkflowPersonOption[];
  tags: TagChip[];
  /** Work tabs and industries already on leads, for suggestions (any text is allowed). */
  workTabs: string[];
  industries: string[];
}

/** The states the State condition offers, by name. */
export const WORKFLOW_STATES: { code: string; name: string }[] = Object.entries(STATE_NAMES)
  .map(([code, name]) => ({ code, name }))
  .sort((a, b) => a.name.localeCompare(b.name));

// --- Checking a rule ------------------------------------------------------------------

export type WorkflowParse = { ok: true; rule: WorkflowRuleInput } | { ok: false; error: string };

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function readPerson(value: unknown): WorkflowPerson | null {
  if (value === "rep") return "rep";
  return isUuid(value) ? value.toLowerCase() : null;
}

function readConditions(raw: unknown): { ok: true; conditions: WorkflowConditions } | { ok: false; error: string } {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: WorkflowConditions = {};
  for (const key of ["workTab", "industry"] as const) {
    const text = oneLine(c[key]);
    if (!text) continue;
    if (text.length > WORKFLOW_CONDITION_TEXT_MAX) {
      return { ok: false, error: `The ${key === "workTab" ? "work tab" : "industry"} can be up to ${WORKFLOW_CONDITION_TEXT_MAX} characters.` };
    }
    out[key] = text;
  }
  const state = oneLine(c.state).toUpperCase();
  if (state) {
    if (!STATE_NAMES[state]) return { ok: false, error: "Choose the state from the list." };
    out.state = state;
  }
  if (c.tagId !== undefined && c.tagId !== null && c.tagId !== "") {
    if (!isUuid(c.tagId)) return { ok: false, error: "Choose the tag from the list." };
    out.tagId = c.tagId.toLowerCase();
  }
  return { ok: true, conditions: out };
}

function readAction(raw: unknown, n: number): { ok: true; action: WorkflowAction } | { ok: false; error: string } {
  const a = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const at = `Action ${n}`;
  if (a.kind === "notify") {
    const to = readPerson(a.to);
    if (!to) return { ok: false, error: `${at}: choose who gets the notification.` };
    const message = oneLine(a.message);
    if (!message) return { ok: false, error: `${at}: write the notification's message.` };
    if (message.length > WORKFLOW_MESSAGE_MAX) return { ok: false, error: `${at}: the message can be up to ${WORKFLOW_MESSAGE_MAX} characters.` };
    return { ok: true, action: { kind: "notify", to, message } };
  }
  if (a.kind === "task") {
    const title = oneLine(a.title);
    if (!title) return { ok: false, error: `${at}: give the task a title.` };
    if (title.length > WORKFLOW_TASK_TITLE_MAX) return { ok: false, error: `${at}: the task title can be up to ${WORKFLOW_TASK_TITLE_MAX} characters.` };
    const days = typeof a.dueInDays === "string" && a.dueInDays.trim() !== "" ? Number(a.dueInDays) : a.dueInDays;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > WORKFLOW_DUE_DAYS_MAX) {
      return { ok: false, error: `${at}: the task is due in a whole number of business days, from 0 to ${WORKFLOW_DUE_DAYS_MAX}.` };
    }
    const owner = readPerson(a.owner);
    if (!owner) return { ok: false, error: `${at}: choose who the task is for.` };
    const action: WorkflowAction = { kind: "task", title, dueInDays: days, owner };
    if (a.time !== undefined && a.time !== null && a.time !== "") {
      const minutes = parseTimeOfDay(a.time);
      if (minutes === null) return { ok: false, error: `${at}: enter the time like 14:30 (US Eastern), or leave it empty.` };
      action.time = timeInputValue(minutes);
    }
    return { ok: true, action };
  }
  if (a.kind === "add_tag" || a.kind === "remove_tag") {
    if (!isUuid(a.tagId)) return { ok: false, error: `${at}: choose the tag to ${a.kind === "add_tag" ? "add" : "remove"}.` };
    return { ok: true, action: { kind: a.kind, tagId: a.tagId.toLowerCase() } };
  }
  return { ok: false, error: `${at}: choose what it does: notify, create a task, add a tag or remove a tag.` };
}

/**
 * Reads a rule from the editor (or a direct request): name, trigger,
 * conditions, one to ten actions. Only the four action kinds exist (rule 2).
 * Whether the tags and people named still exist is the server's check.
 */
export function parseWorkflowRuleInput(raw: unknown): WorkflowParse {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const name = oneLine(r.name);
  if (!name) return { ok: false, error: "Give the rule a name." };
  if (name.length > WORKFLOW_NAME_MAX) return { ok: false, error: `A rule name can be up to ${WORKFLOW_NAME_MAX} characters.` };

  const t = r.trigger && typeof r.trigger === "object" ? (r.trigger as Record<string, unknown>) : {};
  const kind = t.kind;
  if (kind !== "status_changed" && kind !== "rep_assigned" && kind !== "lead_reopened") {
    return { ok: false, error: "Choose when the rule runs." };
  }
  let value: string | null = null;
  const rawValue = t.value === "" || t.value === undefined ? null : t.value;
  if (kind === "status_changed" && rawValue !== null) {
    // Only statuses people can choose now (a retired one, Requested more info, is never entered).
    if (!isChoosableStatus(rawValue)) return { ok: false, error: "Choose the status from the list, or any status." };
    value = rawValue;
  }
  if (kind === "rep_assigned" && rawValue !== null) {
    if (!isUuid(rawValue)) return { ok: false, error: "Choose the rep from the list, or anyone." };
    value = rawValue.toLowerCase();
  }

  const conditions = readConditions(r.conditions);
  if (!conditions.ok) return conditions;

  const list = Array.isArray(r.actions) ? r.actions : [];
  if (list.length === 0) return { ok: false, error: "Add at least one action: a notification, a task or a tag." };
  if (list.length > WORKFLOW_ACTION_MAX) return { ok: false, error: `A rule can have up to ${WORKFLOW_ACTION_MAX} actions.` };
  const actions: WorkflowAction[] = [];
  for (let i = 0; i < list.length; i++) {
    const read = readAction(list[i], i + 1);
    if (!read.ok) return read;
    actions.push(read.action);
  }
  // A rule that adds and removes the same tag would undo itself.
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (a.kind !== "add_tag" && a.kind !== "remove_tag") continue;
    for (let j = i + 1; j < actions.length; j++) {
      const b = actions[j];
      if ((b.kind === "add_tag" || b.kind === "remove_tag") && b.tagId === a.tagId) {
        return {
          ok: false,
          error:
            a.kind === b.kind
              ? `Actions ${i + 1} and ${j + 1} do the same thing to the same tag. Keep one.`
              : `Actions ${i + 1} and ${j + 1} add and remove the same tag. Keep one.`,
        };
      }
    }
  }
  return { ok: true, rule: { name, trigger: { kind, value }, conditions: conditions.conditions, actions } };
}

// --- Matching (the engine) ------------------------------------------------------------

/** What one change did to the lead, as the triggers need it. */
export interface WorkflowChangeFacts {
  /** Statuses the lead moved into with this change, in order (the change's own, then the follow-up's move). */
  statusesEntered: LeadStatus[];
  repBefore: string | null;
  repAfter: string | null;
  /** Back from Trash, or out of Closed for now or Nurture (`isReopen`). */
  reopened: boolean;
}

export function ruleTriggerMatches(trigger: WorkflowTrigger, facts: WorkflowChangeFacts): boolean {
  if (trigger.kind === "status_changed") {
    return trigger.value === null ? facts.statusesEntered.length > 0 : facts.statusesEntered.includes(trigger.value as LeadStatus);
  }
  if (trigger.kind === "rep_assigned") {
    if (!facts.repAfter || facts.repAfter === facts.repBefore) return false;
    return trigger.value === null || trigger.value === facts.repAfter;
  }
  return facts.reopened;
}

/** Whether a change could start any rule at all (the engine reads no rules otherwise). */
export function changeCanTrigger(facts: WorkflowChangeFacts): boolean {
  return facts.statusesEntered.length > 0 || Boolean(facts.repAfter && facts.repAfter !== facts.repBefore) || facts.reopened;
}

/** The lead as the conditions read it. */
export interface WorkflowLeadFacts {
  workTab: string | null;
  industry: string | null;
  /** Two-letter state from the mailing address, or null. */
  state: string | null;
  tagIds: ReadonlySet<string>;
}

const same = (a: string | null, b: string) => (a ?? "").replace(/\s+/g, " ").trim().toLowerCase() === b.toLowerCase();

/** Every condition given must match (none given: it matches). */
export function conditionsMatch(conditions: WorkflowConditions, lead: WorkflowLeadFacts): boolean {
  if (conditions.workTab && !same(lead.workTab, conditions.workTab)) return false;
  if (conditions.industry && !same(lead.industry, conditions.industry)) return false;
  if (conditions.state && lead.state !== conditions.state) return false;
  if (conditions.tagId && !lead.tagIds.has(conditions.tagId)) return false;
  return true;
}

// --- Words ----------------------------------------------------------------------------

/** Names the sentences need: people and tags by id (a missing one reads "a removed person" / "a deleted tag"). */
export interface WorkflowNames {
  person: (id: string) => string | null;
  tag: (id: string) => string | null;
}

export function namesFrom(options: Pick<WorkflowOptions, "people" | "tags">): WorkflowNames {
  const people = new Map(options.people.map((p) => [p.id, p.name]));
  const tags = new Map(options.tags.map((t) => [t.id, t.name]));
  return { person: (id) => people.get(id) ?? null, tag: (id) => tags.get(id) ?? null };
}

const personText = (who: WorkflowPerson, names: WorkflowNames, own: string) =>
  who === "rep" ? own : (names.person(who) ?? "a removed person");
const tagText = (id: string, names: WorkflowNames) => names.tag(id) ?? "a deleted tag";

/** "When a lead's status changes to Interested" / "When a lead is assigned to Sehar" / "When a lead is reopened". */
export function describeTrigger(trigger: WorkflowTrigger, names: WorkflowNames): string {
  if (trigger.kind === "status_changed") {
    return trigger.value && isLeadStatus(trigger.value)
      ? `When a lead's status changes to ${statusLabel(trigger.value)}`
      : "When a lead's status changes";
  }
  if (trigger.kind === "rep_assigned") {
    return trigger.value ? `When a lead is assigned to ${names.person(trigger.value) ?? "a removed person"}` : "When a lead is assigned to a rep";
  }
  return "When a lead is reopened (back from Trash, Closed for now or Nurture)";
}

/** ["its work tab is Board", "its tag is Hot"]; empty when there are none. */
export function describeConditions(conditions: WorkflowConditions, names: WorkflowNames): string[] {
  const parts: string[] = [];
  if (conditions.workTab) parts.push(`its work tab is ${conditions.workTab}`);
  if (conditions.industry) parts.push(`its industry is ${conditions.industry}`);
  if (conditions.state) parts.push(`its state is ${STATE_NAMES[conditions.state] ?? conditions.state}`);
  if (conditions.tagId) parts.push(`its tag is ${tagText(conditions.tagId, names)}`);
  return parts;
}

/** "business day" / "2 business days". */
function businessDaysText(n: number): string {
  if (n === 0) return "today (the next business day on a weekend)";
  return n === 1 ? "in 1 business day" : `in ${n} business days`;
}

/** "notify its rep “Call within the hour”", "create task “Call back” for its rep, due in 2 business days", "add tag Priority". */
export function describeAction(action: WorkflowAction, names: WorkflowNames): string {
  if (action.kind === "notify") return `notify ${personText(action.to, names, "its rep")} “${action.message}”`;
  if (action.kind === "task") {
    const time = action.time ? ` at ${formatTimeOfDay(parseTimeOfDay(action.time) ?? 0)} ET` : "";
    return `create task “${action.title}” for ${personText(action.owner, names, "its rep")}, due ${businessDaysText(action.dueInDays)}${time}`;
  }
  return `${action.kind === "add_tag" ? "add" : "remove"} tag ${tagText(action.tagId, names)}`;
}

function joinAnd(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The preview sentence: "When a lead's status changes to Interested and its
 * tag is Hot, notify its rep “Call within the hour” and add tag Priority."
 */
export function describeWorkflowRule(rule: Pick<WorkflowRuleInput, "trigger" | "conditions" | "actions">, names: WorkflowNames): string {
  const when = describeTrigger(rule.trigger, names);
  const conditions = describeConditions(rule.conditions, names);
  const then = joinAnd(rule.actions.map((a) => describeAction(a, names)));
  return `${when}${conditions.length ? ` and ${conditions.join(" and ")}` : ""}, ${then || "do nothing yet"}.`;
}
