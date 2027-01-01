import { and, asc, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadRotation, leads, organizations, reviewItems, ruleAssignments, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import {
  ASSIGN_BATCH_SIZE,
  ROTATION_RECENT_DAYS,
  type AssignBatchResult,
  type AssignPreview,
  type AssignSkipped,
  type RotationMember,
  type RotationReason,
  type RotationView,
} from "@/lib/lead-rotation";
import { requireAdmin } from "./auth";
import { audit } from "./audit";
import { InvalidInputError, NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, isSystemActor, notifiedBy, publishAppliedChange, type Actor, type AppliedLeadChange, type RulesActor, type Tx } from "./leads";
import { DNC_PHONE_REASON } from "./outreach";

/**
 * Unit 3.3, lead assignment rules (done rules docs/done/lead-assignment.md
 * 1-5; docs/architecture.md, "Lead assignment rules (unit 3.3)").
 *
 * The rotation: every approved person whose `lead_rotation.in_rotation` is
 * true, or, with no choice saved, every approved rep (admins, pending and
 * disabled people are out unless an admin adds them; a pending or disabled
 * person an admin added gets nothing until approved). `assignByRules` gives
 * an unassigned lead to the one who received a lead from the rules longest
 * ago (never first), ties broken by fewest leads from the rules in the last
 * 30 days, then name. It goes through `applyLeadChangeInTx` (the body of
 * `writeLeadChange`) as a hand assignment does, as `RulesActor`: one
 * `assignment` timeline row and the `lead_assigned` notification, both by
 * "the assignment rules", and nothing but the rep changes.
 *
 * Who calls it (rule 1), each inside the transaction that creates the lead:
 * the CSV import's and N8N's new leads with no rep (`writePlan` in
 * src/server/imports.ts), "Add organization" (`createOrganization` in
 * src/server/organizations.ts), the campaign import's new leads
 * (`writePage` in src/server/campaign-import.ts); and the admins' "Assign
 * unassigned leads" (`assignUnassignedBatch` here).
 *
 * Skipped and left unassigned (rule 4): a lead that already has a rep, is do
 * not call, is paused (an open `dnc_phone` Review item) or is in Trash.
 *
 * Locks: the lead and its organization first (`FOR UPDATE`), then the
 * rotation (an advisory lock for the rest of the transaction), in that order
 * everywhere, so the rules can't deadlock with each other or with the
 * import: nothing waits for a lead or organization row while holding the
 * rotation. Changing the rotation takes the same lock, so it waits for an
 * assignment in progress.
 */

type Reader = Database | Tx;

const ROTATION_LOCK = sql`select pg_advisory_xact_lock(hashtext('properlypr:lead-rotation'))`;

/** An open `dnc_phone` Review item on the lead: its outreach is paused (src/server/outreach.ts). */
const PAUSED = sql`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id}
  and ${reviewItems.reason} = ${DNC_PHONE_REASON} and ${reviewItems.resolvedAt} is null)`;

/** The lead or its organization is in Trash. */
const IN_TRASH = sql`(${leads.deletedAt} is not null or ${organizations.deletedAt} is not null)`;

/** Leads the rules gave this person in the last 30 days. */
const RECENT_COUNT = sql<number>`(select count(*) from ${ruleAssignments} where ${ruleAssignments.userId} = ${users.id}
  and ${ruleAssignments.createdAt} > now() - ${sql.raw(`interval '${Number(ROTATION_RECENT_DAYS)} days'`)})`.mapWith(Number);

/** In the rotation: the admin's choice, or the default (reps in, admins out). */
const IN_ROTATION = sql<boolean>`coalesce(${leadRotation.inRotation}, ${users.role} = 'rep')`;

// --- The rotation -----------------------------------------------------------------

interface Candidate {
  id: string;
  name: string;
  lastAssignedAt: number | null;
  recent: number;
}

/**
 * The people who may receive a lead now, under the rotation's lock for the
 * rest of `tx`. Callers that assign several leads in one transaction load it
 * once and pass it to each `assignByRules`.
 */
export interface Rotation {
  candidates: Candidate[];
  /** The latest instant handed out (ms), so instants within one transaction stay in order. */
  lastStamp: number;
}

export async function loadRotationInTx(tx: Tx): Promise<Rotation> {
  await tx.execute(ROTATION_LOCK);
  const rows = await tx
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      lastAssignedAt: leadRotation.lastAssignedAt,
      recent: RECENT_COUNT,
    })
    .from(users)
    .leftJoin(leadRotation, eq(leadRotation.userId, users.id))
    .where(and(eq(users.status, "approved"), IN_ROTATION));
  const candidates = rows.map((r) => ({
    id: r.id,
    name: displayName(r) ?? r.email,
    lastAssignedAt: r.lastAssignedAt ? r.lastAssignedAt.getTime() : null,
    recent: r.recent,
  }));
  const lastStamp = Math.max(0, ...candidates.map((c) => c.lastAssignedAt ?? 0));
  return { candidates, lastStamp };
}

/** Who gets the next lead: received one longest ago (never first), then fewest in 30 days, then name. */
export function pickNext(candidates: readonly Candidate[]): Candidate | null {
  let best: Candidate | null = null;
  for (const c of candidates) {
    if (!best || compareCandidates(c, best) < 0) best = c;
  }
  return best;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.lastAssignedAt !== b.lastAssignedAt) {
    if (a.lastAssignedAt === null) return -1;
    if (b.lastAssignedAt === null) return 1;
    return a.lastAssignedAt - b.lastAssignedAt;
  }
  if (a.recent !== b.recent) return a.recent - b.recent;
  const byName = a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  if (byName) return byName;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// --- Assigning one lead -----------------------------------------------------------------

export type RuleSkipReason = "has_rep" | "do_not_call" | "paused" | "trash" | "gone" | "no_reps";

export type RuleAssignment =
  | { state: "assigned"; repId: string; repName: string; outcome: AppliedLeadChange }
  | { state: "skipped"; reason: RuleSkipReason };

/** The rules as the actor of their changes; `trigger` is whoever's action made them run. */
export function rulesActorFor(trigger: Actor | null): RulesActor {
  return { system: "rules", triggeredById: trigger && !isSystemActor(trigger) ? trigger.id : null };
}

/**
 * Gives one lead that has no rep to the next person in the rotation (see the
 * module comment), inside the caller's transaction. Locks the lead, checks it
 * is unassigned, not do not call, not paused and not in Trash (otherwise
 * `skipped`, nothing written), takes the rotation's lock, picks, and applies
 * the assignment through `applyLeadChangeInTx` as the rules. Records the
 * instant on the person's rotation row and one `rule_assignments` row.
 *
 * `trigger`: the person whose action made the lead (not notified if the lead
 * goes to them), or an integration. `rotation`: one already loaded in this
 * transaction (it must have been loaded after the lead was locked, or the
 * lead must be one this transaction created). `after`: the timeline row is
 * dated after this instant (the caller's own rows for the lead), and never
 * before the database's clock.
 *
 * The caller publishes `outcome` after its commit (`publishAppliedChange`, or
 * its own event for a new lead, with `notifiedBy(outcome)`).
 */
export async function assignByRules(
  tx: Tx,
  leadId: string,
  trigger: Actor | null,
  { rotation, after }: { rotation?: Rotation; after?: Date } = {},
): Promise<RuleAssignment> {
  if (!isUuid(leadId)) return { state: "skipped", reason: "gone" };
  const [current] = await tx
    .select({
      assignedRepId: leads.assignedRepId,
      doNotCall: leads.doNotCall,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      paused: sql<boolean>`${PAUSED}`,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    // The lead and its organization (the assignment updates both), before the rotation's lock.
    .for("update")
    .limit(1);
  if (!current) return { state: "skipped", reason: "gone" };
  if (current.deletedAt || current.orgDeletedAt) return { state: "skipped", reason: "trash" };
  if (current.assignedRepId !== null) return { state: "skipped", reason: "has_rep" };
  if (current.doNotCall) return { state: "skipped", reason: "do_not_call" };
  if (current.paused) return { state: "skipped", reason: "paused" };

  const rot = rotation ?? (await loadRotationInTx(tx));
  const next = pickNext(rot.candidates);
  if (!next) return { state: "skipped", reason: "no_reps" };

  const afterMs = after ? after.getTime() + 1 : 0;
  const outcome = await applyLeadChangeInTx(tx, rulesActorFor(trigger), leadId, (lead) => ({
    set: { assignedRepId: next.id },
    organizationRep: next.id,
    history: {
      kind: "assignment",
      fromStatus: lead.status,
      toStatus: lead.status,
      source: "rules",
      note: `Assigned to ${next.name}`,
      // After the rows that created the lead (which share the transaction's start, or the import's instant).
      createdAt: sql<Date>`greatest(clock_timestamp(), ${new Date(afterMs).toISOString()}::timestamptz)`,
    },
  }));
  if (!outcome.row) return { state: "skipped", reason: "has_rep" };

  // Strictly later than anything handed out before, so several leads in one transaction rotate.
  const stamp = Math.max(Date.now(), rot.lastStamp + 1);
  rot.lastStamp = stamp;
  next.lastAssignedAt = stamp;
  next.recent += 1;
  const at = new Date(stamp);
  await tx
    .insert(leadRotation)
    .values({ userId: next.id, lastAssignedAt: at })
    .onConflictDoUpdate({ target: leadRotation.userId, set: { lastAssignedAt: at, updatedAt: at } });
  await tx.insert(ruleAssignments).values({ userId: next.id, leadId, createdAt: at, updatedAt: at });
  return { state: "assigned", repId: next.id, repName: next.name, outcome };
}

/**
 * Rule 1 at a creation point: the new leads (this transaction's own, created
 * with no rep) go through `assignByRules` with one rotation load. Leads that
 * are do not call or paused stay unassigned; with nobody in the rotation,
 * all do. Returns what was assigned, and who was notified, for the caller to
 * publish after its commit.
 */
export async function assignNewLeadsByRulesInTx(
  tx: Tx,
  leadIds: readonly string[],
  trigger: Actor | null,
  { after }: { after?: Date } = {},
): Promise<{ assigned: { leadId: string; repId: string; outcome: AppliedLeadChange }[]; notified: string[] }> {
  const assigned: { leadId: string; repId: string; outcome: AppliedLeadChange }[] = [];
  const notified: string[] = [];
  if (!leadIds.length) return { assigned, notified };
  // The leads are this transaction's own (uncommitted, so nobody else can hold their locks): taking
  // the rotation's lock before theirs can't wait on anyone holding the rotation.
  const rotation = await loadRotationInTx(tx);
  if (!rotation.candidates.length) return { assigned, notified };
  for (const leadId of leadIds) {
    const result = await assignByRules(tx, leadId, trigger, { rotation, after });
    if (result.state !== "assigned") continue;
    assigned.push({ leadId, repId: result.repId, outcome: result.outcome });
    notified.push(...notifiedBy(result.outcome));
  }
  return { assigned, notified: [...new Set(notified)] };
}

// --- Settings → "Lead rotation" (rule 2) ---------------------------------------------------

function reasonOf(explicit: boolean | null, role: "admin" | "rep", status: string): RotationReason {
  if (explicit === true) return "added";
  if (explicit === false) return "on_leave";
  return role === "rep" && status === "approved" ? "default_in" : "default_out";
}

async function loadView(reader: Reader): Promise<RotationView> {
  const rows = await reader
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.status,
      explicit: leadRotation.inRotation,
      lastAssignedAt: leadRotation.lastAssignedAt,
      recent: RECENT_COUNT,
    })
    .from(users)
    .leftJoin(leadRotation, eq(leadRotation.userId, users.id));
  const members: RotationMember[] = rows.map((r) => {
    const reason = reasonOf(r.explicit, r.role, r.status);
    const inRotation = reason === "added" || reason === "default_in";
    return {
      id: r.id,
      name: displayName(r) ?? r.email,
      email: r.email,
      role: r.role,
      status: r.status,
      inRotation,
      reason,
      receives: inRotation && r.status === "approved",
      lastAssignedAt: r.lastAssignedAt ? r.lastAssignedAt.toISOString() : null,
      recentCount: r.recent,
    };
  });
  // In first, then out; approved before pending and disabled; then by name.
  const statusRank = { approved: 0, pending: 1, disabled: 2 } as const;
  members.sort(
    (a, b) =>
      Number(b.inRotation) - Number(a.inRotation) ||
      statusRank[a.status] - statusRank[b.status] ||
      a.name.localeCompare(b.name, "en", { sensitivity: "base" }),
  );
  return { members, receiving: members.filter((m) => m.receives).length };
}

/** The rotation card's data. Admins only. */
export async function getLeadRotation(): Promise<RotationView> {
  await requireAdmin();
  return loadView(await getDb());
}

/**
 * Puts a person in the rotation or takes them out ("on leave"). Admins
 * only; anyone may be put in or taken out (a pending or disabled person put
 * in gets nothing until approved). Leads they have stay theirs. Returns the
 * card's data as it now is.
 */
export async function setRotationMembership(userId: string, inRotation: boolean): Promise<RotationView> {
  const admin = await requireAdmin();
  if (typeof userId !== "string" || !isUuid(userId)) throw new InvalidInputError("Choose someone from the list.");
  if (typeof inRotation !== "boolean") throw new InvalidInputError("Choose in or out.");
  const db = await getDb();
  return db.transaction(async (tx) => {
    // Waits for an assignment in progress, so a batch never mixes the old and new rotation.
    await tx.execute(ROTATION_LOCK);
    const [person] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
    if (!person) throw new NotFoundError("That person is no longer in the CRM.");
    const [before] = await tx.select({ inRotation: leadRotation.inRotation }).from(leadRotation).where(eq(leadRotation.userId, userId)).limit(1);
    const now = new Date();
    await tx
      .insert(leadRotation)
      .values({ userId, inRotation, changedById: admin.id, changedAt: now })
      .onConflictDoUpdate({
        target: leadRotation.userId,
        set: { inRotation, changedById: admin.id, changedAt: now, updatedAt: now },
      });
    // Unit 6.3: null before means "the default for their role" (never set).
    if (before?.inRotation !== inRotation) {
      await audit(tx, {
        actor: admin,
        action: "settings.rotation_changed",
        target: { type: "settings", id: "lead_rotation", label: `Lead rotation: ${person.name?.trim() || person.email}` },
        before: { inRotation: before?.inRotation ?? null },
        after: { inRotation },
        details: { userId },
      });
    }
    return loadView(tx);
  });
}

// --- "Assign unassigned leads" (rule 1) -----------------------------------------------------

/** Unassigned leads outside Trash that aren't do not call or paused. */
function eligibleLeads(after: string | null): SQL {
  return and(
    isNull(leads.assignedRepId),
    isNull(leads.deletedAt),
    isNull(organizations.deletedAt),
    eq(leads.doNotCall, false),
    sql`not ${PAUSED}`,
    after ? gt(leads.id, after) : undefined,
  )!;
}

async function countUnassigned(reader: Reader): Promise<{ eligible: number } & Omit<AssignSkipped, "changed">> {
  const [row] = await reader
    .select({
      trash: sql<number>`count(*) filter (where ${IN_TRASH})`.mapWith(Number),
      doNotCall: sql<number>`count(*) filter (where not ${IN_TRASH} and ${leads.doNotCall})`.mapWith(Number),
      paused: sql<number>`count(*) filter (where not ${IN_TRASH} and not ${leads.doNotCall} and ${PAUSED})`.mapWith(Number),
      eligible: sql<number>`count(*) filter (where not ${IN_TRASH} and not ${leads.doNotCall} and not ${PAUSED})`.mapWith(Number),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(isNull(leads.assignedRepId));
  return { eligible: row?.eligible ?? 0, doNotCall: row?.doNotCall ?? 0, paused: row?.paused ?? 0, trash: row?.trash ?? 0 };
}

/** The question before the button runs: how many leads, to how many reps, and what is left alone. Admins only. */
export async function previewAssignUnassigned(): Promise<AssignPreview> {
  await requireAdmin();
  const db = await getDb();
  const [counts, receivers] = await Promise.all([
    countUnassigned(db),
    db
      .select({ name: users.name, email: users.email })
      .from(users)
      .leftJoin(leadRotation, eq(leadRotation.userId, users.id))
      .where(and(eq(users.status, "approved"), IN_ROTATION))
      .orderBy(asc(users.name), asc(users.email)),
  ]);
  return {
    eligible: counts.eligible,
    reps: receivers.length,
    repNames: receivers.map((r) => displayName(r) ?? r.email),
    skipped: { doNotCall: counts.doNotCall, paused: counts.paused, trash: counts.trash, changed: 0 },
  };
}

/**
 * One batch of "Assign unassigned leads" (admins only): up to
 * `ASSIGN_BATCH_SIZE` eligible leads after `after` (by id), locked, then
 * each through `assignByRules` with one rotation, in one transaction; the
 * changes are published after the commit. The screen calls it again with
 * `next` until it is null, so no request runs long whatever the number of
 * leads. The last batch (no leads left) also counts what is left alone.
 */
export async function assignUnassignedBatch(after: string | null): Promise<AssignBatchResult> {
  const admin = await requireAdmin();
  if (after !== null && (typeof after !== "string" || !isUuid(after))) throw new InvalidInputError("Start the assignment again.");
  const db = await getDb();
  const done = await db.transaction(async (tx) => {
    // The leads and their organizations first (in id order, so two batches can't deadlock), then
    // the rotation: the assignment updates both rows, and an import that holds an organization's row
    // waits for the rotation itself, so the batch must never wait for a row while holding the rotation.
    const rows = await tx
      .select({ id: leads.id })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eligibleLeads(after))
      .orderBy(asc(leads.id))
      .limit(ASSIGN_BATCH_SIZE)
      .for("update");
    if (!rows.length) return { rows, noReps: false, results: [] as { leadId: string; result: RuleAssignment }[] };
    const rotation = await loadRotationInTx(tx);
    if (!rotation.candidates.length) return { rows, noReps: true, results: [] };
    const results: { leadId: string; result: RuleAssignment }[] = [];
    for (const { id } of rows) results.push({ leadId: id, result: await assignByRules(tx, id, admin, { rotation }) });
    return { rows, noReps: false, results };
  });

  const actor = rulesActorFor(admin);
  const byRep = new Map<string, { repId: string; repName: string; count: number }>();
  let changed = 0;
  for (const { leadId, result } of done.results) {
    if (result.state !== "assigned") {
      changed++;
      continue;
    }
    const entry = byRep.get(result.repId) ?? { repId: result.repId, repName: result.repName, count: 0 };
    entry.count++;
    byRep.set(result.repId, entry);
    try {
      await publishAppliedChange(db, actor, leadId, result.outcome);
    } catch (error) {
      // Saved either way; open screens catch up on their next load.
      console.error(`Assign unassigned leads: lead ${leadId} was assigned but couldn't be published live.`, error instanceof Error ? error.message : error);
    }
  }
  const last = done.rows.length === 0 || done.noReps;
  const left = last ? await countUnassigned(db) : null;
  return {
    assigned: [...byRep.values()],
    changed,
    next: last ? null : done.rows[done.rows.length - 1].id,
    noReps: done.noReps,
    skipped: left ? { doNotCall: left.doNotCall, paused: left.paused, trash: left.trash, changed: 0 } : null,
  };
}
