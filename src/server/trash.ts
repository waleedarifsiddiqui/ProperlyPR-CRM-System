import { and, asc, count, desc, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { DELETE_WORD, isDeleteConfirmed } from "@/lib/delete-confirm";
import { isUuid } from "@/lib/lead-query";
import type { TrashChange, TrashItem, TrashPage } from "@/lib/record-sections";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canEditOrganization, canViewLead } from "./lead-access";
import { applyLeadChangeInTx, displayName, publishAppliedChange, type Tx } from "./leads";
import { createPrimaryContactsInTx } from "./contact-store";
import { runWorkflowRulesInTx } from "./workflow-rules";

/**
 * Trash (unit 1.7): soft delete and restore. Nothing is ever hard-deleted
 * from the UI: "Move to Trash" sets `deletedAt` and `deletedById` on the
 * organization and its leads, and every list, Today, Interested, Review,
 * search and Download CSV already leave deleted rows out.
 *
 * Who (docs/decisions.md, "Permissions (decided 2026-12-19)"):
 * - Move one organization to Trash: admins, and reps on the organizations they
 *   can edit (their own and unassigned ones).
 * - Move several at once: admins only.
 * - Restore: admins anything; a rep only what they moved to Trash themselves
 *   (and can still see).
 *
 * Every write locks the leads first, then the organization, the order every
 * other writer uses (applyLeadChangeInTx, the CSV import, editing), so they
 * can't deadlock. Each lead gets a "Moved to Trash" / "Restored" timeline
 * entry and a new version; after the commit, open screens are told: a trashed
 * lead is dropped (`lead.hidden`), a restored one comes back (`lead.changed`).
 * Neither touches the lead's status, its do-not-call flag or its history.
 */

const NOT_FOUND = "That organization no longer exists or isn't yours to see.";
const BULK_LIMIT = 200;
const TRASH_LIST_LIMIT = 200;

/** Admins restore anything; a rep restores what they moved to Trash themselves. */
export function canRestoreOrganization(
  user: Pick<CurrentUser, "id" | "role">,
  organization: { deletedById: string | null; assignedRepId: string | null },
): boolean {
  if (user.role === "admin") return true;
  return organization.deletedById === user.id && canViewLead(user, organization.assignedRepId);
}

async function trashAs(db: Database, user: CurrentUser, organizationId: string): Promise<TrashChange> {
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  // Someone who can't see it is told it isn't there (the record's answer).
  const [visible] = await db
    .select({ assignedRepId: organizations.assignedRepId })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!visible || !canViewLead(user, visible.assignedRepId)) throw new NotFoundError(NOT_FOUND);

  const now = new Date();
  const outcome = await db.transaction(async (tx) => {
    // Leads first (each locked by applyLeadChangeInTx, which also checks the
    // person may change it), then the organization.
    const leadRows = await tx
      .select({ id: leads.id })
      .from(leads)
      .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
      .orderBy(asc(leads.createdAt), asc(leads.id));
    const applied: { leadId: string; outcome: Awaited<ReturnType<typeof applyLeadChangeInTx>> }[] = [];
    for (const { id } of leadRows) {
      const result = await applyLeadChangeInTx(tx, user, id, (lead) => ({
        set: { deletedAt: now, deletedById: user.id },
        history: { kind: "trashed", fromStatus: lead.status, toStatus: lead.status, source: "manual", note: null },
      }));
      applied.push({ leadId: id, outcome: result });
    }

    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update").limit(1);
    if (!org || !canViewLead(user, org.assignedRepId)) throw new NotFoundError(NOT_FOUND);
    if (org.deletedAt) throw new InvalidInputError(`${org.name} is already in Trash.`);
    if (!canEditOrganization(user, org.assignedRepId)) {
      throw new ForbiddenError("This organization is assigned to another rep. Only they or an admin can move it to Trash.");
    }
    await tx
      .update(organizations)
      .set({ deletedAt: now, deletedById: user.id, updatedAt: now })
      .where(eq(organizations.id, organizationId));
    // Unit 6.3: the organization's own row (each lead's came with its change above).
    await audit(tx, {
      actor: user,
      action: "organization.trashed",
      target: { type: "organization", id: organizationId, label: org.name },
      before: { deletedAt: null },
      after: { deletedAt: now },
      details: { leads: applied.length },
    });
    return { name: org.name, applied };
  });

  for (const { leadId, outcome: applied } of outcome.applied) {
    await publishAppliedChange(db, user, leadId, applied, { trashed: true });
  }
  return {
    organizationId,
    name: outcome.name,
    leadIds: outcome.applied.map((a) => a.leadId),
    leads: [],
  };
}

async function restoreAs(db: Database, user: CurrentUser, organizationId: string): Promise<TrashChange> {
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  const outcome = await db.transaction(async (tx: Tx) => {
    const leadRows = await tx
      .select()
      .from(leads)
      .where(eq(leads.organizationId, organizationId))
      .orderBy(asc(leads.createdAt), asc(leads.id))
      .for("update");
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update").limit(1);
    if (!org || !canViewLead(user, org.assignedRepId)) throw new NotFoundError(NOT_FOUND);
    if (!org.deletedAt) throw new InvalidInputError(`${org.name} isn't in Trash.`);
    if (!canRestoreOrganization(user, org)) {
      throw new ForbiddenError("Only the person who moved it to Trash, or an admin, can restore it.");
    }
    const deletedAt = org.deletedAt.getTime();
    const now = new Date();
    await tx
      .update(organizations)
      .set({ deletedAt: null, deletedById: null, updatedAt: now })
      .where(eq(organizations.id, organizationId));

    const restored: { leadId: string; outcome: Awaited<ReturnType<typeof applyLeadChangeInTx>> }[] = [];
    for (const lead of leadRows) {
      // Only the leads that went to Trash with it. Status, the do-not-call
      // flag and the timeline stay exactly as they were.
      if (!lead.deletedAt || lead.deletedAt.getTime() !== deletedAt) continue;
      await tx
        .update(leads)
        .set({ deletedAt: null, deletedById: null, version: lead.version + 1, updatedAt: now })
        .where(eq(leads.id, lead.id));
      const [row] = await tx
        .insert(leadStatusHistory)
        .values({
          leadId: lead.id,
          kind: "restored",
          fromStatus: lead.status,
          toStatus: lead.status,
          source: "manual",
          changedById: user.id,
        })
        .returning();
      // Unit 6.1 (done rule platform.md 1): back from Trash is "lead reopened" for the workflow rules,
      // run here in the same transaction (Restore doesn't go through applyLeadChangeInTx).
      const workflow = await runWorkflowRulesInTx(tx, {
        leadId: lead.id,
        historyId: row.id,
        at: row.createdAt,
        facts: { statusesEntered: [], repBefore: lead.assignedRepId, repAfter: lead.assignedRepId, reopened: true },
      });
      restored.push({
        leadId: lead.id,
        outcome: {
          previousAssignedRepId: lead.assignedRepId,
          row,
          ...(workflow?.notified.length ? { notified: workflow.notified } : {}),
          ...(workflow?.taskOwnerIds.length ? { workflowTaskOwnerIds: workflow.taskOwnerIds } : {}),
        },
      });
    }
    // Unit 3.10: a lead whose contacts left it (a merge carried them to the survivor) gets its person back
    // as its one contact, the primary (nothing for a lead that still has contacts).
    await createPrimaryContactsInTx(
      tx,
      restored.map((r) => r.leadId),
      user.id,
    );
    // Unit 6.3: the organization and each lead that came back with it.
    await audit(tx, [
      {
        actor: user,
        action: "organization.restored",
        target: { type: "organization", id: organizationId, label: org.name },
        before: { deletedAt: org.deletedAt },
        after: { deletedAt: null },
        details: { leads: restored.length },
      },
      ...restored.map((r) => ({
        actor: user,
        action: "lead.restored" as const,
        target: { type: "lead" as const, id: r.leadId, label: org.name },
        before: { deletedAt: org.deletedAt },
        after: { deletedAt: null },
        details: { organizationId, timelineEntryId: r.outcome.row?.id ?? null },
      })),
    ]);
    return { name: org.name, restored };
  });

  const summaries = [];
  for (const { leadId, outcome: applied } of outcome.restored) {
    summaries.push((await publishAppliedChange(db, user, leadId, applied)).lead);
  }
  return {
    organizationId,
    name: outcome.name,
    leadIds: outcome.restored.map((r) => r.leadId),
    leads: summaries,
  };
}

/** "Move to Trash" for one organization and its leads (admins; reps on their own and unassigned ones). */
export async function trashOrganization(organizationId: string): Promise<TrashChange> {
  const user = await requireUser();
  const db = await getDb();
  return trashAs(db, user, organizationId);
}

/** Restores one organization and the leads that went to Trash with it. */
export async function restoreOrganization(organizationId: string): Promise<TrashChange> {
  const user = await requireUser();
  const db = await getDb();
  return restoreAs(db, user, organizationId);
}

type Refusal = { organizationId: string; reason: string };

async function eachOrganization(
  organizationIds: string[],
  work: (id: string) => Promise<TrashChange>,
): Promise<{ done: TrashChange[]; refused: Refusal[] }> {
  if (!Array.isArray(organizationIds) || organizationIds.length === 0) {
    throw new InvalidInputError("Select at least one organization.");
  }
  if (organizationIds.length > BULK_LIMIT) throw new InvalidInputError(`Select up to ${BULK_LIMIT} at a time.`);
  const done: TrashChange[] = [];
  const refused: Refusal[] = [];
  for (const id of new Set(organizationIds)) {
    try {
      done.push(await work(id));
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof InvalidInputError) {
        refused.push({ organizationId: id, reason: error.message });
      } else {
        throw error;
      }
    }
  }
  return { done, refused };
}

/**
 * Moves several organizations to Trash at once. Admins only (reps delete one at a time).
 *
 * Unit 3.22 (done rules `docs/done/delete-confirm.md`, rule 1): more than one
 * organization needs `confirmation` to be exactly "DELETE", what the person
 * typed in the box; without it nothing is moved. One organization needs no
 * typing (one tap with Undo, like the record's Move to Trash).
 */
export async function trashOrganizations(
  organizationIds: string[],
  confirmation?: string,
): Promise<{ trashed: TrashChange[]; refused: Refusal[] }> {
  const user = await requireUser();
  if (user.role !== "admin") {
    throw new ForbiddenError("Only admins can move several organizations to Trash at once. Open one to move it on its own.");
  }
  const many = Array.isArray(organizationIds) ? new Set(organizationIds).size : 0;
  if (many > 1 && !isDeleteConfirmed(confirmation)) {
    throw new InvalidInputError(`Type ${DELETE_WORD} to move ${many} organizations to Trash. Nothing was moved.`);
  }
  const db = await getDb();
  const { done, refused } = await eachOrganization(organizationIds, (id) => trashAs(db, user, id));
  return { trashed: done, refused };
}

/** Restores several organizations at once (Undo of a bulk Move to Trash). Admins only. */
export async function restoreOrganizations(
  organizationIds: string[],
): Promise<{ restored: TrashChange[]; refused: Refusal[] }> {
  const user = await requireUser();
  if (user.role !== "admin") throw new ForbiddenError("Only admins can restore several organizations at once.");
  const db = await getDb();
  const { done, refused } = await eachOrganization(organizationIds, (id) => restoreAs(db, user, id));
  return { restored: done, refused };
}

const deleters = alias(users, "deleters");

/**
 * The Trash list: deleted organizations, newest first. Admins see all of
 * them; a rep sees the deleted organizations that were theirs or unassigned
 * (whoever deleted them), and may restore the ones they deleted themselves.
 */
export async function listTrash(): Promise<TrashPage> {
  const user = await requireUser();
  const db = await getDb();
  const conditions: (SQL | undefined)[] = [isNotNull(organizations.deletedAt)];
  if (user.role !== "admin") {
    conditions.push(or(isNull(organizations.assignedRepId), eq(organizations.assignedRepId, user.id)));
  }
  const where = and(...conditions);
  const [{ total }] = await db.select({ total: count() }).from(organizations).where(where);
  const firstLeadStatus = sql<LeadStatus | null>`(select ${leads.status} from ${leads} where ${leads.organizationId} = ${organizations.id} order by ${leads.createdAt}, ${leads.id} limit 1)`;
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      deletedAt: organizations.deletedAt,
      deletedById: organizations.deletedById,
      assignedRepId: organizations.assignedRepId,
      repName: users.name,
      repEmail: users.email,
      deleterName: deleters.name,
      deleterEmail: deleters.email,
      status: firstLeadStatus,
      doNotCall: sql<boolean>`coalesce((select bool_or(${leads.doNotCall}) from ${leads} where ${leads.organizationId} = ${organizations.id}), false)`,
    })
    .from(organizations)
    .leftJoin(users, eq(organizations.assignedRepId, users.id))
    .leftJoin(deleters, eq(organizations.deletedById, deleters.id))
    .where(where)
    .orderBy(desc(organizations.deletedAt), asc(organizations.name), asc(organizations.id))
    .limit(TRASH_LIST_LIMIT);

  const items: TrashItem[] = rows.map((r) => ({
    organizationId: r.id,
    name: r.name,
    deletedAt: (r.deletedAt ?? new Date(0)).toISOString(),
    deletedByName: r.deleterEmail ? displayName({ name: r.deleterName, email: r.deleterEmail }) : null,
    deletedByYou: r.deletedById === user.id,
    assignedRepName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
    status: r.status ?? null,
    doNotCall: Boolean(r.doNotCall),
    canRestore: canRestoreOrganization(user, { deletedById: r.deletedById, assignedRepId: r.assignedRepId }),
  }));
  return { items, total, limit: TRASH_LIST_LIMIT };
}
