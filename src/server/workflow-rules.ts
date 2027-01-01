import { and, asc, count, desc, eq, inArray, isNotNull, max, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  followUpSettings,
  leadStatusHistory,
  leadTags,
  leads,
  notifications,
  organizations,
  tags,
  tasks,
  users,
  workflowRuleRuns,
  workflowRules,
  type WorkflowRuleRow,
} from "@/db/schema";
import { addBusinessDays, isBusinessDay } from "@/lib/default-steps";
import { DEFAULT_FOLLOW_UP_TIMES, parseTimeOfDay, type FollowUpTimes } from "@/lib/follow-up";
import { parseAddressState } from "@/lib/lead-zone";
import { isUuid } from "@/lib/lead-query";
import { isTagColor } from "@/lib/tags";
import { formatEasternInSentence } from "@/lib/tasks";
import { easternDate, easternInstant } from "@/lib/time";
import {
  changeCanTrigger,
  conditionsMatch,
  parseWorkflowRuleInput,
  ruleTriggerMatches,
  WORKFLOW_ACTOR_LABEL,
  WORKFLOW_RUNS_SHOWN,
  type WorkflowAction,
  type WorkflowActionDone,
  type WorkflowChangeFacts,
  type WorkflowConditions,
  type WorkflowOptions,
  type WorkflowRuleInput,
  type WorkflowRuleView,
  type WorkflowRunView,
  type WorkflowTrigger,
} from "@/lib/workflow-rules";
import { audit, auditDiff, type AuditActor } from "./audit";
import { auditTaskInTx } from "./audit-lead";
import { requireAdmin } from "./auth";
import { InvalidInputError, NotFoundError } from "./errors";
import { canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 6.1, workflow rules (done rules docs/done/platform.md 1-3;
 * docs/architecture.md, "Workflow rules (unit 6.1)").
 *
 * **The engine.** `runWorkflowRulesInTx` is called from `applyLeadChangeInTx`
 * (src/server/leads.ts), the one path every change to an existing lead takes
 * (people, bulk changes, the assignment rules' rotation, JustCall, Instantly,
 * imports, N8N), inside the change's transaction and under its lock on the
 * lead, after the change, its timeline row and the follow-up engine's work
 * are written; from Restore (src/server/trash.ts) for a lead back from
 * Trash; and from the follow-up engine (`rulesForMove` in
 * src/server/follow-up.ts) when it moves the status on its own outside a
 * lead change (the end of a track after a step is completed or its email or
 * invite sent). It:
 *  1. works out what the change did (`WorkflowChangeFacts`): statuses entered,
 *     the rep before and after, reopened or not; a change that can trigger
 *     nothing (a note, an edit, a tag) reads no rules at all;
 *  2. reads the enabled rules in position order (a paused rule is skipped)
 *     and keeps those whose trigger matches;
 *  3. reads the lead once (work tab, industry, state, tags) and keeps the
 *     rules whose conditions all match. Every rule is judged against this one
 *     reading, before any rule's actions, so a rule that adds a tag can never
 *     make another rule (or itself) match in the same change;
 *  4. claims each remaining rule for this change with one
 *     `workflow_rule_runs` row (unique on rule and the change's timeline row,
 *     `ON CONFLICT DO NOTHING`): the same change never runs the same rule
 *     twice, whatever retries or bulk paths do (rule 3);
 *  5. performs the actions in order, each writing a `workflow_rule` timeline
 *     row naming the rule (rule 2), and stores what was done or skipped on the
 *     run row.
 *
 * **Loop safety (rule 3).** Only a status change, a new rep or a reopen
 * triggers a rule, and no action can do any of those: a notification, a task
 * and a tag are the only actions, and they are written here directly, never
 * through `applyLeadChangeInTx`. So an action can't start a rule, and the
 * engine never calls itself.
 *
 * **Never (rule 2).** Nothing here writes `leads` (status, rep, do not call,
 * do not email or any other column), sends an email or a text, places a
 * call or exports anything.
 */

// --- The engine -----------------------------------------------------------------------

/** Settings' follow-up times (the same row `loadFollowUpTimes` in src/server/follow-up.ts reads), or the defaults. */
async function followUpTimesIn(tx: Tx): Promise<FollowUpTimes> {
  const [row] = await tx.select().from(followUpSettings).where(eq(followUpSettings.id, "default")).limit(1);
  return row ? { firstSlotMinutes: row.firstSlotMinutes, secondSlotMinutes: row.secondSlotMinutes } : { ...DEFAULT_FOLLOW_UP_TIMES };
}

export interface WorkflowChange {
  leadId: string;
  /** The timeline row the triggering change wrote (the run's key with the rule). */
  historyId: string;
  /** When that row is dated: the rules' rows come after it (the assignment rules date theirs past the transaction's start). */
  at?: Date;
  facts: WorkflowChangeFacts;
}

/** What the rules did, for the caller to publish after its commit. */
export interface WorkflowResult {
  /** People given a bell notification (`notification.changed`). */
  notified: string[];
  /** Owners of tasks the rules created (`task.changed`). */
  taskOwnerIds: string[];
}

interface PersonRow {
  id: string;
  name: string | null;
  email: string;
  role: "admin" | "rep";
  status: string;
}

type Resolved = { ok: true; person: PersonRow } | { ok: false; why: string };

/** The rule row's trigger, read defensively (a bad stored value triggers nothing). */
function triggerOf(rule: WorkflowRuleRow): WorkflowTrigger | null {
  const kind = rule.triggerKind;
  if (kind !== "status_changed" && kind !== "rep_assigned" && kind !== "lead_reopened") return null;
  return { kind, value: kind === "lead_reopened" ? null : (rule.triggerValue ?? null) };
}

function actionsOf(rule: WorkflowRuleRow): WorkflowAction[] {
  return Array.isArray(rule.actions) ? rule.actions.filter((a) => a && typeof a === "object" && typeof a.kind === "string") : [];
}

function conditionsOf(rule: WorkflowRuleRow): WorkflowConditions {
  return rule.conditions && typeof rule.conditions === "object" && !Array.isArray(rule.conditions) ? rule.conditions : {};
}

/**
 * Runs the enabled rules this change triggers on one lead, inside the
 * change's transaction (see the module comment). Returns null when no rule
 * ran.
 */
export async function runWorkflowRulesInTx(tx: Tx, change: WorkflowChange): Promise<WorkflowResult | null> {
  if (!changeCanTrigger(change.facts)) return null;

  const enabled = await tx
    .select()
    .from(workflowRules)
    .where(eq(workflowRules.enabled, true))
    .orderBy(asc(workflowRules.position), asc(workflowRules.createdAt), asc(workflowRules.id));
  const triggered = enabled.filter((rule) => {
    const trigger = triggerOf(rule);
    return trigger !== null && ruleTriggerMatches(trigger, change.facts);
  });
  if (!triggered.length) return null;

  // One reading of the lead for every rule (step 3 of the module comment).
  const [lead] = await tx
    .select({
      id: leads.id,
      organizationId: leads.organizationId,
      status: leads.status,
      assignedRepId: leads.assignedRepId,
      workTab: leads.workTab,
      deletedAt: leads.deletedAt,
      organizationName: organizations.name,
      industry: organizations.industry,
      mailingAddress: organizations.mailingAddress,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, change.leadId))
    .limit(1);
  if (!lead || lead.deletedAt) return null;
  const tagRows = await tx.select({ tagId: leadTags.tagId }).from(leadTags).where(eq(leadTags.leadId, lead.id));
  const facts = {
    workTab: lead.workTab,
    industry: lead.industry,
    state: parseAddressState(lead.mailingAddress)?.state ?? null,
    tagIds: new Set(tagRows.map((t) => t.tagId)),
  };
  const matching = triggered.filter((rule) => conditionsMatch(conditionsOf(rule), facts));
  if (!matching.length) return null;

  // The people and tags the actions name, read once.
  const personIds = new Set<string>();
  const tagIds = new Set<string>();
  if (lead.assignedRepId) personIds.add(lead.assignedRepId);
  for (const rule of matching) {
    for (const a of actionsOf(rule)) {
      if (a.kind === "notify" && a.to !== "rep" && isUuid(a.to)) personIds.add(a.to);
      if (a.kind === "task" && a.owner !== "rep" && isUuid(a.owner)) personIds.add(a.owner);
      if ((a.kind === "add_tag" || a.kind === "remove_tag") && isUuid(a.tagId)) tagIds.add(a.tagId);
    }
  }
  const people = personIds.size
    ? await tx
        .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
        .from(users)
        .where(inArray(users.id, [...personIds]))
    : [];
  const personById = new Map<string, PersonRow>(people.map((p) => [p.id, p]));
  // Key share: a tag can't be deleted while this change puts it on the lead (as `setLeadTag` does).
  const tagList = tagIds.size
    ? await tx.select({ id: tags.id, name: tags.name }).from(tags).where(inArray(tags.id, [...tagIds])).for("key share")
    : [];
  const tagById = new Map(tagList.map((t) => [t.id, t.name]));

  const resolve = (who: string): Resolved => {
    if (who === "rep") {
      if (!lead.assignedRepId) return { ok: false, why: "the lead has no rep" };
      const rep = personById.get(lead.assignedRepId);
      if (!rep) return { ok: false, why: "the lead's rep couldn't be found" };
      if (rep.status !== "approved") return { ok: false, why: `the lead's rep, ${displayName(rep) ?? rep.email}, isn't an approved user now` };
      return { ok: true, person: rep };
    }
    const person = personById.get(who);
    if (!person) return { ok: false, why: "the person it names was removed" };
    const name = displayName(person) ?? person.email;
    if (person.status !== "approved") return { ok: false, why: `${name} isn't an approved user now` };
    if (!canViewLead(person, lead.assignedRepId)) return { ok: false, why: `${name} can't see this lead (it is another rep's)` };
    return { ok: true, person };
  };

  let times: FollowUpTimes | null = null;
  const now = new Date();
  // After the change's own row and the follow-up engine's (dated now() + a few ms), in order.
  const after = (change.at ?? now).toISOString();
  let offsetMs = 50;
  const writeRow = async (note: string) => {
    const offset = `${offsetMs++} milliseconds`;
    await tx.insert(leadStatusHistory).values({
      leadId: lead.id,
      kind: "workflow_rule",
      fromStatus: lead.status,
      toStatus: lead.status,
      source: "crm",
      changedById: null,
      actorLabel: WORKFLOW_ACTOR_LABEL,
      note,
      createdAt: sql<Date>`greatest(now(), ${after}::timestamptz) + ${offset}::interval` as SQL<Date>,
    });
  };

  const notified = new Set<string>();
  const taskOwnerIds = new Set<string>();
  let ran = 0;
  for (const rule of matching) {
    // Rule 3: one run per rule per change. A second attempt for the same change (a retry) finds the row and stops.
    const [claimed] = await tx
      .insert(workflowRuleRuns)
      .values({ ruleId: rule.id, leadId: lead.id, historyId: change.historyId })
      .onConflictDoNothing({ target: [workflowRuleRuns.ruleId, workflowRuleRuns.historyId] })
      .returning({ id: workflowRuleRuns.id });
    if (!claimed) continue;
    ran++;
    const label = `Rule “${rule.name}”`;
    // Batch 6 merge (done rule platform.md 7): each action the rule performs is an audit row by `system:workflow_rule (<rule>)`.
    const ruleActor: AuditActor = { system: "workflow_rule", label: rule.name };
    const ruleDetails = { ruleId: rule.id, ruleName: rule.name, historyId: change.historyId };
    const done: WorkflowActionDone[] = [];
    for (const action of actionsOf(rule)) {
      if (action.kind === "notify") {
        const who = resolve(action.to);
        if (!who.ok) {
          done.push({ kind: "notify", done: false, text: `Skipped the notification: ${who.why}` });
          continue;
        }
        const name = displayName(who.person) ?? who.person.email;
        await tx.insert(notifications).values({
          userId: who.person.id,
          kind: "workflow_rule",
          leadId: lead.id,
          actorId: null,
          actorLabel: WORKFLOW_ACTOR_LABEL,
          details: { ruleName: rule.name, message: action.message },
        });
        notified.add(who.person.id);
        await writeRow(`${label} notified ${name}: “${action.message}”`);
        await audit(tx, {
          actor: ruleActor,
          action: "lead.workflow_notification",
          target: { type: "lead", id: lead.id, label: lead.organizationName },
          after: { notified: name, message: action.message },
          details: { ...ruleDetails, userId: who.person.id, organizationId: lead.organizationId },
        });
        done.push({ kind: "notify", done: true, text: `Notified ${name}` });
      } else if (action.kind === "task") {
        const who = resolve(action.owner);
        if (!who.ok) {
          done.push({ kind: "task", done: false, text: `Skipped the task “${action.title}”: ${who.why}` });
          continue;
        }
        times ??= await followUpTimesIn(tx);
        const minutes = (action.time ? parseTimeOfDay(action.time) : null) ?? times.firstSlotMinutes;
        // N business days on (Monday to Friday, US Eastern); 0 is today, or the next business day on a weekend.
        const today = easternDate(now);
        const days = Math.max(0, Math.floor(Number(action.dueInDays) || 0));
        const day = days === 0 && !isBusinessDay(today) ? addBusinessDays(today, 1) : addBusinessDays(today, days);
        const at = easternInstant(day, Math.floor(minutes / 60), minutes % 60);
        const dueAt = at.getTime() < now.getTime() ? now : at;
        const name = displayName(who.person) ?? who.person.email;
        const [task] = await tx.insert(tasks).values({
          leadId: lead.id,
          organizationId: lead.organizationId,
          ownerId: who.person.id,
          // Made by the CRM, not by a person: the bell lists it as new for its owner.
          createdById: null,
          assignedById: null,
          assignedAt: sql<Date>`now()`,
          // A Custom task (its own title): a reminder, never the lead's call obligation or an outreach task.
          type: "custom",
          title: action.title,
          note: `Made by the workflow rule “${rule.name}”.`,
          dueAt,
          status: "open",
        }).returning({ id: tasks.id });
        taskOwnerIds.add(who.person.id);
        await writeRow(`${label} created task “${action.title}” (due ${formatEasternInSentence(dueAt)}) for ${name}`);
        await auditTaskInTx(tx, ruleActor, "task.created", lead, { id: task.id, title: action.title }, {
          after: { type: "custom", title: action.title, ownerId: who.person.id, owner: name, dueAt },
          details: ruleDetails,
        });
        done.push({ kind: "task", done: true, text: `Created task “${action.title}” for ${name}, due ${formatEasternInSentence(dueAt)}` });
      } else if (action.kind === "add_tag" || action.kind === "remove_tag") {
        const tagName = tagById.get(action.tagId);
        const verb = action.kind === "add_tag" ? "add" : "remove";
        if (!tagName) {
          done.push({ kind: action.kind, done: false, text: `Skipped: the tag to ${verb} was deleted` });
          continue;
        }
        if (action.kind === "add_tag") {
          const added = await tx
            .insert(leadTags)
            .values({ leadId: lead.id, tagId: action.tagId, addedById: null })
            .onConflictDoNothing()
            .returning({ tagId: leadTags.tagId });
          if (!added.length) {
            done.push({ kind: "add_tag", done: false, text: `Skipped: the lead already had tag ${tagName}` });
            continue;
          }
          await writeRow(`${label} added tag ${tagName}`);
          await audit(tx, {
            actor: ruleActor,
            action: "lead.tag_added",
            target: { type: "lead", id: lead.id, label: lead.organizationName },
            after: { tag: tagName },
            details: { ...ruleDetails, tagId: action.tagId, organizationId: lead.organizationId },
          });
          done.push({ kind: "add_tag", done: true, text: `Added tag ${tagName}` });
        } else {
          const removed = await tx
            .delete(leadTags)
            .where(and(eq(leadTags.leadId, lead.id), eq(leadTags.tagId, action.tagId)))
            .returning({ tagId: leadTags.tagId });
          if (!removed.length) {
            done.push({ kind: "remove_tag", done: false, text: `Skipped: the lead didn't have tag ${tagName}` });
            continue;
          }
          await writeRow(`${label} removed tag ${tagName}`);
          await audit(tx, {
            actor: ruleActor,
            action: "lead.tag_removed",
            target: { type: "lead", id: lead.id, label: lead.organizationName },
            before: { tag: tagName },
            details: { ...ruleDetails, tagId: action.tagId, organizationId: lead.organizationId },
          });
          done.push({ kind: "remove_tag", done: true, text: `Removed tag ${tagName}` });
        }
      }
    }
    await tx.update(workflowRuleRuns).set({ actionsDone: done, updatedAt: now }).where(eq(workflowRuleRuns.id, claimed.id));
  }
  if (!ran) return null;
  return { notified: [...notified], taskOwnerIds: [...taskOwnerIds] };
}

// --- Settings (admins) ----------------------------------------------------------------

const NOT_FOUND_RULE = "That rule no longer exists. Reload the page to see the current rules.";

/** Every rule in position order, with who saved it last and its runs (Settings → "Workflow rules"). */
export async function listWorkflowRules(): Promise<WorkflowRuleView[]> {
  await requireAdmin();
  const db = await getDb();
  const rows = await db
    .select({
      rule: workflowRules,
      updatedByName: users.name,
      updatedByEmail: users.email,
      runCount: sql<number>`(select count(*)::int from ${workflowRuleRuns} where ${workflowRuleRuns.ruleId} = ${workflowRules.id})`.mapWith(Number),
      lastRunAt: sql<string | null>`(select max(${workflowRuleRuns.createdAt}) from ${workflowRuleRuns} where ${workflowRuleRuns.ruleId} = ${workflowRules.id})`,
    })
    .from(workflowRules)
    .leftJoin(users, eq(workflowRules.updatedById, users.id))
    .orderBy(asc(workflowRules.position), asc(workflowRules.createdAt), asc(workflowRules.id));
  return rows.map(({ rule, updatedByName, updatedByEmail, runCount, lastRunAt }) => ({
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    position: rule.position,
    trigger: triggerOf(rule) ?? { kind: "status_changed", value: null },
    conditions: conditionsOf(rule),
    actions: actionsOf(rule),
    updatedAt: rule.updatedAt.toISOString(),
    updatedByName: updatedByEmail ? displayName({ name: updatedByName, email: updatedByEmail }) : null,
    runCount,
    lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
  }));
}

/** What the editor offers: approved people, tags, and work tabs and industries already in use. */
export async function getWorkflowOptions(): Promise<WorkflowOptions> {
  await requireAdmin();
  const db = await getDb();
  const [people, tagRows, workTabs, industries] = await Promise.all([
    db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role })
      .from(users)
      .where(eq(users.status, "approved"))
      .orderBy(asc(sql`lower(coalesce(${users.name}, ${users.email}))`), asc(users.id)),
    db.select({ id: tags.id, name: tags.name, color: tags.color }).from(tags).orderBy(asc(sql`lower(${tags.name})`), asc(tags.id)),
    db
      .selectDistinct({ value: sql<string>`btrim(${leads.workTab})` })
      .from(leads)
      .where(and(isNotNull(leads.workTab), sql`btrim(${leads.workTab}) <> ''`))
      .orderBy(sql`btrim(${leads.workTab})`)
      .limit(200),
    db
      .selectDistinct({ value: sql<string>`btrim(${organizations.industry})` })
      .from(organizations)
      .where(and(isNotNull(organizations.industry), sql`btrim(${organizations.industry}) <> ''`))
      .orderBy(sql`btrim(${organizations.industry})`)
      .limit(200),
  ]);
  return {
    people: people.map((p) => ({ id: p.id, name: displayName(p) ?? p.email, role: p.role })),
    tags: tagRows.map((t) => ({ id: t.id, name: t.name, color: isTagColor(t.color) ? t.color : "slate" })),
    workTabs: workTabs.map((w) => w.value),
    industries: industries.map((i) => i.value),
  };
}

/** The tags and people a rule names must exist (and the people be approved) when it is saved. */
async function checkReferences(rule: WorkflowRuleInput): Promise<void> {
  const db = await getDb();
  const tagIds = new Set<string>();
  const personIds = new Set<string>();
  if (rule.conditions.tagId) tagIds.add(rule.conditions.tagId);
  if (rule.trigger.kind === "rep_assigned" && rule.trigger.value) personIds.add(rule.trigger.value);
  for (const a of rule.actions) {
    if (a.kind === "add_tag" || a.kind === "remove_tag") tagIds.add(a.tagId);
    if (a.kind === "notify" && a.to !== "rep") personIds.add(a.to);
    if (a.kind === "task" && a.owner !== "rep") personIds.add(a.owner);
  }
  if (tagIds.size) {
    const found = await db.select({ id: tags.id }).from(tags).where(inArray(tags.id, [...tagIds]));
    if (found.length !== tagIds.size) throw new InvalidInputError("A tag this rule names no longer exists. Choose the tags again.");
  }
  if (personIds.size) {
    const found = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, [...personIds]), eq(users.status, "approved")));
    if (found.length !== personIds.size) {
      throw new InvalidInputError("A person this rule names isn't an approved user any more. Choose the people again.");
    }
  }
}

function readInput(raw: unknown): WorkflowRuleInput {
  const parsed = parseWorkflowRuleInput(raw);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return parsed.rule;
}

/** A new rule (admins), enabled, at the end of the list. */
export async function createWorkflowRule(raw: unknown): Promise<WorkflowRuleView[]> {
  const user = await requireAdmin();
  const rule = readInput(raw);
  await checkReferences(rule);
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [{ last }] = await tx.select({ last: max(workflowRules.position) }).from(workflowRules);
    const [row] = await tx
      .insert(workflowRules)
      .values({
        name: rule.name,
        enabled: true,
        triggerKind: rule.trigger.kind,
        triggerValue: rule.trigger.value,
        conditions: rule.conditions,
        actions: rule.actions,
        position: (last ?? -1) + 1,
        createdById: user.id,
        updatedById: user.id,
      })
      .returning();
    // Batch 6 merge (done rule platform.md 7): settings changes are audit rows, in the change's transaction.
    await audit(tx, {
      actor: user,
      action: "workflow_rule.created",
      target: { type: "workflow_rule", id: row.id, label: row.name },
      after: auditedRule(row),
    });
  });
  return listWorkflowRules();
}

/** A rule's audited fields (batch 6 merge; done rule platform.md 7). */
function auditedRule(row: WorkflowRuleRow): Record<string, unknown> {
  return {
    name: row.name,
    enabled: row.enabled,
    triggerKind: row.triggerKind,
    triggerValue: row.triggerValue,
    conditions: row.conditions,
    actions: row.actions,
    position: row.position,
  };
}

/** Saves an edited rule (admins). Its runs so far stay as they were. */
export async function updateWorkflowRule(ruleId: unknown, raw: unknown): Promise<WorkflowRuleView[]> {
  const user = await requireAdmin();
  if (!isUuid(ruleId)) throw new NotFoundError(NOT_FOUND_RULE);
  const rule = readInput(raw);
  await checkReferences(rule);
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [before] = await tx.select().from(workflowRules).where(eq(workflowRules.id, ruleId)).for("update").limit(1);
    if (!before) throw new NotFoundError(NOT_FOUND_RULE);
    const [after] = await tx
      .update(workflowRules)
      .set({
        name: rule.name,
        triggerKind: rule.trigger.kind,
        triggerValue: rule.trigger.value,
        conditions: rule.conditions,
        actions: rule.actions,
        updatedById: user.id,
        updatedAt: new Date(),
      })
      .where(eq(workflowRules.id, ruleId))
      .returning();
    const changes = auditDiff(auditedRule(before), auditedRule(after));
    if (changes) {
      await audit(tx, { actor: user, action: "workflow_rule.edited", target: { type: "workflow_rule", id: after.id, label: after.name }, ...changes });
    }
  });
  return listWorkflowRules();
}

/** Pauses a rule (`enabled` false) or turns it back on (admins). */
export async function setWorkflowRuleEnabled(ruleId: unknown, enabled: unknown): Promise<WorkflowRuleView[]> {
  const user = await requireAdmin();
  if (!isUuid(ruleId)) throw new NotFoundError(NOT_FOUND_RULE);
  if (typeof enabled !== "boolean") throw new InvalidInputError("Choose on or paused.");
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ enabled: workflowRules.enabled })
      .from(workflowRules)
      .where(eq(workflowRules.id, ruleId))
      .for("update")
      .limit(1);
    if (!before) throw new NotFoundError(NOT_FOUND_RULE);
    const [row] = await tx
      .update(workflowRules)
      .set({ enabled, updatedById: user.id, updatedAt: new Date() })
      .where(eq(workflowRules.id, ruleId))
      .returning({ id: workflowRules.id, name: workflowRules.name });
    if (before.enabled !== enabled) {
      await audit(tx, {
        actor: user,
        action: enabled ? "workflow_rule.resumed" : "workflow_rule.paused",
        target: { type: "workflow_rule", id: row.id, label: row.name },
        before: { enabled: before.enabled },
        after: { enabled },
      });
    }
  });
  return listWorkflowRules();
}

/** Deletes a rule and its run log (admins). What it already did on leads (timeline rows, tasks, tags, notifications) stays. */
export async function deleteWorkflowRule(ruleId: unknown): Promise<WorkflowRuleView[]> {
  const user = await requireAdmin();
  if (!isUuid(ruleId)) throw new NotFoundError(NOT_FOUND_RULE);
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [deleted] = await tx.delete(workflowRules).where(eq(workflowRules.id, ruleId)).returning();
    if (!deleted) throw new NotFoundError(NOT_FOUND_RULE);
    await audit(tx, {
      actor: user,
      action: "workflow_rule.deleted",
      target: { type: "workflow_rule", id: deleted.id, label: deleted.name },
      before: auditedRule(deleted),
    });
  });
  return listWorkflowRules();
}

/** Moves a rule one place up or down the list (admins): rules run in this order. */
export async function moveWorkflowRule(ruleId: unknown, direction: unknown): Promise<WorkflowRuleView[]> {
  const user = await requireAdmin();
  if (!isUuid(ruleId)) throw new NotFoundError(NOT_FOUND_RULE);
  if (direction !== "up" && direction !== "down") throw new InvalidInputError("Move it up or down.");
  const db = await getDb();
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: workflowRules.id, name: workflowRules.name, position: workflowRules.position })
      .from(workflowRules)
      .orderBy(asc(workflowRules.position), asc(workflowRules.createdAt), asc(workflowRules.id))
      .for("update");
    const order = rows.map((r) => r.id);
    const at = order.indexOf(ruleId);
    if (at < 0) throw new NotFoundError(NOT_FOUND_RULE);
    const to = direction === "up" ? at - 1 : at + 1;
    if (to < 0 || to >= order.length) return;
    [order[at], order[to]] = [order[to], order[at]];
    // Positions 0..n-1 in the new order (ties from two rules added at once are settled here too).
    for (let i = 0; i < order.length; i++) {
      const row = rows.find((r) => r.id === order[i])!;
      if (row.position !== i) await tx.update(workflowRules).set({ position: i }).where(eq(workflowRules.id, order[i]));
    }
    // Batch 6 merge (done rule platform.md 7): the move, as places in the list counted from 1.
    await audit(tx, {
      actor: user,
      action: "workflow_rule.moved",
      target: { type: "workflow_rule", id: ruleId, label: rows[at].name },
      before: { place: at + 1 },
      after: { place: to + 1 },
      details: { direction, swappedWith: rows[to].name },
    });
  });
  return listWorkflowRules();
}

/** A rule's latest runs (admins): when, which lead, what each action did. */
export async function listWorkflowRuleRuns(ruleId: unknown): Promise<WorkflowRunView[]> {
  await requireAdmin();
  if (!isUuid(ruleId)) throw new NotFoundError(NOT_FOUND_RULE);
  const db = await getDb();
  const [exists] = await db.select({ n: count() }).from(workflowRules).where(eq(workflowRules.id, ruleId));
  if (!exists?.n) throw new NotFoundError(NOT_FOUND_RULE);
  const rows = await db
    .select({
      id: workflowRuleRuns.id,
      at: workflowRuleRuns.createdAt,
      leadId: workflowRuleRuns.leadId,
      organizationId: leads.organizationId,
      leadName: organizations.name,
      leadDeletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      actionsDone: workflowRuleRuns.actionsDone,
    })
    .from(workflowRuleRuns)
    .innerJoin(leads, eq(workflowRuleRuns.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(workflowRuleRuns.ruleId, ruleId))
    .orderBy(desc(workflowRuleRuns.createdAt), desc(workflowRuleRuns.id))
    .limit(WORKFLOW_RUNS_SHOWN);
  return rows.map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    leadId: r.leadId,
    organizationId: r.organizationId,
    leadName: r.leadName,
    inTrash: Boolean(r.leadDeletedAt || r.orgDeletedAt),
    actions: Array.isArray(r.actionsDone) ? r.actionsDone : [],
  }));
}
