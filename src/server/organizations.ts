import { and, asc, count, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import { importBatches, leads, organizations, users } from "@/db/schema";
import { isUuid, PAGE_SIZE } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import {
  describeFields,
  ORGANIZATION_FIELD_NAMES,
  parseOrganizationEdit,
  type OrganizationField,
  type OrganizationRecord,
  type ParsedValue,
} from "@/lib/organization-record";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canEditOrganization, canViewLead } from "./lead-access";
import { applyLeadChangeInTx, displayName, loadLeadDetail, publishAppliedChange } from "./leads";
import { reviewItemsForOrganization } from "./review";

/**
 * Organizations as such (one row per organization, whatever number of leads
 * it has). The workspace lists are lead-centred (src/server/leads.ts) because
 * there is one lead per organization today; these functions serve the
 * organization record and organization-level lists.
 *
 * Same rules as leads: `requireUser()` first; reps see organizations assigned
 * to them plus unassigned ones; deleted ones are never returned.
 */

export interface OrganizationListItem {
  id: string;
  name: string;
  industry: string | null;
  assignedRepId: string | null;
  assignedRepName: string | null;
  leadCount: number;
  /** Status of the organization's first lead, if any. */
  primaryLeadId: string | null;
  primaryStatus: LeadStatus | null;
}

export interface OrganizationQuery {
  q?: string;
  /** User ids or "unassigned". */
  reps?: string[];
  page?: number;
}

function visibleTo(user: CurrentUser): SQL {
  const conditions: (SQL | undefined)[] = [isNull(organizations.deletedAt)];
  if (user.role !== "admin") {
    conditions.push(or(isNull(organizations.assignedRepId), eq(organizations.assignedRepId, user.id)));
  }
  return and(...conditions)!;
}

export async function listOrganizations(
  query: OrganizationQuery = {},
): Promise<{ rows: OrganizationListItem[]; total: number; page: number }> {
  const user = await requireUser();
  const db = await getDb();
  const conditions: (SQL | undefined)[] = [visibleTo(user)];
  if (query.q?.trim()) {
    conditions.push(ilike(organizations.name, `%${query.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
  }
  if (query.reps?.length) {
    const ids = query.reps.filter(isUuid);
    conditions.push(
      or(
        ids.length ? inArray(organizations.assignedRepId, ids) : undefined,
        query.reps.includes("unassigned") ? isNull(organizations.assignedRepId) : undefined,
      ),
    );
  }
  const where = and(...conditions);
  const [{ total }] = await db.select({ total: count() }).from(organizations).where(where);
  const page = Math.max(1, Math.min(query.page ?? 1, Math.max(1, Math.ceil(total / PAGE_SIZE))));

  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      industry: organizations.industry,
      assignedRepId: organizations.assignedRepId,
      repName: users.name,
      repEmail: users.email,
      leadCount: sql<number>`(select count(*)::int from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null)`,
      primaryLeadId: sql<string | null>`(select ${leads.id} from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null order by ${leads.createdAt}, ${leads.id} limit 1)`,
      primaryStatus: sql<LeadStatus | null>`(select ${leads.status} from ${leads} where ${leads.organizationId} = ${organizations.id} and ${leads.deletedAt} is null order by ${leads.createdAt}, ${leads.id} limit 1)`,
    })
    .from(organizations)
    .leftJoin(users, eq(organizations.assignedRepId, users.id))
    .where(where)
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);

  return {
    rows: rows.map((r) => ({
      id: r.id,
      name: r.name,
      industry: r.industry,
      assignedRepId: r.assignedRepId,
      assignedRepName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
      leadCount: Number(r.leadCount),
      primaryLeadId: r.primaryLeadId,
      primaryStatus: r.primaryStatus,
    })),
    total,
    page,
  };
}

// --- The organization record (unit 1.5) -------------------------------------------

const NOT_FOUND = "That organization no longer exists or isn't yours to see.";

/**
 * Everything the organization page shows: its details, its first lead with
 * the timeline (through the same `loadLeadDetail` as the slide-over), the
 * open review items the viewer may see, the import it came from (admins) and
 * whether the viewer may edit it.
 *
 * Visibility is the leads' rule: admins see every organization; a rep sees
 * one assigned to them or to nobody, and not one whose lead belongs to another
 * rep. Anything else, or an id that doesn't exist, is `NotFoundError`, the
 * same answer, so a rep can't tell another rep's organization from none.
 *
 * A deleted organization the viewer could otherwise see comes back as
 * `{ state: "trash" }` with its name only: the page says it is in Trash and
 * offers no editing.
 */
export async function getOrganizationRecord(organizationId: string): Promise<OrganizationRecord> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  const [row] = await db
    .select({ organization: organizations, repName: users.name, repEmail: users.email })
    .from(organizations)
    .leftJoin(users, eq(organizations.assignedRepId, users.id))
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!row || !canViewLead(user, row.organization.assignedRepId)) throw new NotFoundError(NOT_FOUND);
  const org = row.organization;

  const [first] = await db
    .select({ id: leads.id, assignedRepId: leads.assignedRepId })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id))
    .limit(1);
  // The lead's rep is the one that counts for a rep (they are kept in step).
  if (first && !canViewLead(user, first.assignedRepId)) throw new NotFoundError(NOT_FOUND);

  if (org.deletedAt) {
    return { state: "trash", id: org.id, name: org.name, deletedAt: org.deletedAt.toISOString() };
  }

  const [lead, reviewItems, importBatch] = await Promise.all([
    first ? loadLeadDetail(db, user, first.id) : Promise.resolve(null),
    reviewItemsForOrganization(db, user, organizationId),
    // Where it came from: admins see every import; a rep sees only the ones
    // they uploaded themselves (the batch filter's rule, src/server/imports.ts).
    org.importBatchId
      ? db
          .select({
            id: importBatches.id,
            fileName: importBatches.fileName,
            createdAt: importBatches.createdAt,
            uploadedById: importBatches.uploadedById,
          })
          .from(importBatches)
          .where(eq(importBatches.id, org.importBatchId))
          .limit(1)
          .then(([b]) =>
            b && (user.role === "admin" || b.uploadedById === user.id)
              ? { id: b.id, fileName: b.fileName, createdAt: b.createdAt.toISOString() }
              : null,
          )
      : Promise.resolve(null),
  ]);

  return {
    state: "ready",
    organization: {
      id: org.id,
      name: org.name,
      industry: org.industry,
      ein: org.ein,
      website: org.website,
      domain: org.domain,
      mailingAddress: org.mailingAddress,
      focusArea: org.focusArea,
      mission: org.mission,
      reportedRevenueUsd: org.reportedRevenueUsd,
      taxPeriod: org.taxPeriod,
      researchNotes: org.researchNotes,
      researchSource: org.researchSource,
      assignedRepId: org.assignedRepId,
      assignedRepName: row.repEmail ? displayName({ name: row.repName, email: row.repEmail }) : null,
      createdAt: org.createdAt.toISOString(),
    },
    lead,
    reviewItems,
    importBatch,
    canEdit: canEditOrganization(user, first ? first.assignedRepId : org.assignedRepId),
  };
}

/**
 * Saves an edit of an organization's details and its contact (the fields
 * from the 24-column CSV; see ORGANIZATION_FIELDS). `changes` holds only the
 * fields the person changed, as text, so two people editing different fields
 * don't overwrite each other.
 *
 * Who: admins, and reps on their own and unassigned organizations
 * (`canEditOrganization`, widened in unit 1.6). A rep who can't see the
 * organization gets `NotFoundError`. A deleted organization can't be edited.
 *
 * One transaction locks the lead and the organization, writes both, bumps the
 * lead's version and adds an "edit" entry to the timeline naming the fields;
 * after the commit the change is published, so open screens update live.
 * Editing contact details never contacts anyone, so it is allowed on a
 * do-not-call lead, and it can't clear the do-not-call flag.
 */
export async function updateOrganizationDetails(
  organizationId: string,
  changes: Partial<Record<OrganizationField, string>>,
): Promise<{ changed: OrganizationField[]; lead: LeadSummary | null }> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError(NOT_FOUND);
  const parsed = parseOrganizationEdit(changes);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);

  const outcome = await db.transaction(async (tx) => {
    // Lead first, then organization: the same order as every other writer
    // (applyLeadChangeInTx, the CSV import), so two of them can't deadlock.
    const [lead] = await tx
      .select()
      .from(leads)
      .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
      .orderBy(asc(leads.createdAt), asc(leads.id))
      .for("update")
      .limit(1);
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update").limit(1);
    if (!org || !canViewLead(user, org.assignedRepId)) throw new NotFoundError(NOT_FOUND);
    if (lead && !canViewLead(user, lead.assignedRepId)) throw new NotFoundError(NOT_FOUND);
    if (org.deletedAt) throw new InvalidInputError("This organization is in Trash, so it can't be edited.");
    if (!canEditOrganization(user, lead ? lead.assignedRepId : org.assignedRepId)) {
      throw new ForbiddenError("This organization is assigned to another rep. Only they or an admin can edit it.");
    }

    // Only what really differs from what is stored now.
    const orgSet: Record<string, ParsedValue> = {};
    for (const [field, value] of Object.entries(parsed.organization)) {
      if ((org as Record<string, unknown>)[field] !== value) orgSet[field] = value as ParsedValue;
    }
    const leadSet: Record<string, ParsedValue> = {};
    if (Object.keys(parsed.lead).length && !lead) {
      throw new InvalidInputError("This organization has no lead, so there is no contact to edit.");
    }
    for (const [field, value] of Object.entries(parsed.lead)) {
      if ((lead as Record<string, unknown>)[field] !== value) leadSet[field] = value as ParsedValue;
    }
    // In the form's order, so the timeline reads the way the page does.
    const changed = ORGANIZATION_FIELD_NAMES.filter((f) => f in orgSet || f in leadSet);
    if (!changed.length) return { changed, leadId: lead?.id ?? null, applied: null };

    if (Object.keys(orgSet).length) {
      await tx
        .update(organizations)
        .set({ ...(orgSet as Partial<typeof organizations.$inferInsert>), updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
    }
    if (!lead) return { changed, leadId: null, applied: null };
    const applied = await applyLeadChangeInTx(tx, user, lead.id, (current) => ({
      set: leadSet as Partial<typeof leads.$inferInsert>,
      history: {
        kind: "edit",
        fromStatus: current.status,
        toStatus: current.status,
        source: "manual",
        note: `Edited ${describeFields(changed)}.`,
      },
    }));
    return { changed, leadId: lead.id, applied };
  });

  if (!outcome.leadId || !outcome.applied) {
    return { changed: outcome.changed, lead: null };
  }
  const result = await publishAppliedChange(db, user, outcome.leadId, outcome.applied);
  return { changed: outcome.changed, lead: result.lead };
}

/** One organization with the ids of its leads. */
export async function getOrganization(
  organizationId: string,
): Promise<{ organization: typeof organizations.$inferSelect; leadIds: string[] }> {
  const user = await requireUser();
  const db = await getDb();
  if (!isUuid(organizationId)) throw new NotFoundError("That organization no longer exists or isn't yours to see.");
  const [organization] = await db
    .select()
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), visibleTo(user)))
    .limit(1);
  if (!organization) throw new NotFoundError("That organization no longer exists or isn't yours to see.");
  const leadRows = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id));
  return { organization, leadIds: leadRows.map((l) => l.id) };
}
