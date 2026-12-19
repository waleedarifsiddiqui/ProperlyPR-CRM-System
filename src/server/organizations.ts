import { and, asc, count, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { importBatches, leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { isUuid, PAGE_SIZE } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { domainKey, nameKey } from "@/lib/org-import";
import {
  describeFields,
  ORGANIZATION_FIELD_NAMES,
  parseNewOrganization,
  parseOrganizationEdit,
  type OrganizationField,
  type OrganizationRecord,
  type ParsedValue,
} from "@/lib/organization-record";
import type { CreateOrganizationResult, DuplicateMatch, DuplicateReason } from "@/lib/record-sections";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { assertCallCanBeSortedOut, attachCallToNewLeadInTx, publishAttachedCall } from "./call-review";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canAssignReps, canEditOrganization, canViewLead } from "./lead-access";
import { applyLeadChangeInTx, displayName, loadLeadDetail, publishAppliedChange } from "./leads";
import { reviewItemsForOrganization } from "./review";
import { canRestoreOrganization } from "./trash";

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
 * `{ state: "trash" }` with its name, who deleted it and whether this person
 * may restore it: the page says it is in Trash and offers no editing.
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
    const [deleter] = org.deletedById
      ? await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, org.deletedById)).limit(1)
      : [];
    return {
      state: "trash",
      id: org.id,
      name: org.name,
      deletedAt: org.deletedAt.toISOString(),
      deletedByName: deleter ? displayName(deleter) : null,
      canRestore: canRestoreOrganization(user, org),
    };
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

// --- Add organization by hand (unit 1.7) -----------------------------------------------

const normalisedName = sql<string>`lower(regexp_replace(btrim(${organizations.name}), '\\s+', ' ', 'g'))`;
const DUPLICATE_LIMIT = 10;

/**
 * Organizations in the CRM (not in Trash) that look like this one, by the
 * CSV import's rules (src/server/imports.ts): the same EIN; or the same name
 * (ignoring case and spacing) and the same domain, unless both have different
 * EINs; and, separately, the same phone number. A person may only learn the
 * name and id of matches they could open; another rep's organization is
 * reported without either ("assigned to another rep").
 */
export async function findDuplicateOrganizations(
  db: Database,
  user: CurrentUser,
  candidate: { name: string; ein: string | null; domain: string | null; phone: string | null },
): Promise<DuplicateMatch[]> {
  const ein = candidate.ein && /^\d{9}$/.test(candidate.ein) ? candidate.ein : null;
  const domain = domainKey(candidate.domain);
  const key = nameKey(candidate.name);
  const found = new Map<string, { id: string; name: string; repId: string | null; reasons: Set<DuplicateReason> }>();
  const note = (id: string, name: string, repId: string | null, reason: DuplicateReason) => {
    const entry = found.get(id) ?? { id, name, repId, reasons: new Set<DuplicateReason>() };
    entry.reasons.add(reason);
    found.set(id, entry);
  };

  if (ein || domain) {
    const rows = await db
      .select({
        id: organizations.id,
        name: organizations.name,
        ein: organizations.ein,
        domain: organizations.domain,
        repId: organizations.assignedRepId,
      })
      .from(organizations)
      .where(
        and(
          isNull(organizations.deletedAt),
          or(ein ? eq(organizations.ein, ein) : undefined, domain ? eq(normalisedName, key) : undefined),
        ),
      )
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .limit(100);
    for (const r of rows) {
      const theirEin = r.ein && /^\d{9}$/.test(r.ein) ? r.ein : null;
      if (ein && theirEin === ein) note(r.id, r.name, r.repId, "ein");
      else if (domain && domainKey(r.domain) === domain && nameKey(r.name) === key && !(ein && theirEin && ein !== theirEin)) {
        note(r.id, r.name, r.repId, "name_domain");
      }
    }
  }
  if (candidate.phone) {
    const rows = await db
      .select({ id: organizations.id, name: organizations.name, repId: leads.assignedRepId })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(eq(leads.phone, candidate.phone), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .limit(100);
    for (const r of rows) note(r.id, r.name, r.repId, "phone");
  }

  const order: DuplicateReason[] = ["ein", "name_domain", "phone"];
  return [...found.values()].slice(0, DUPLICATE_LIMIT).map((m) => {
    const visible = canViewLead(user, m.repId);
    return {
      organizationId: visible ? m.id : null,
      name: visible ? m.name : null,
      reasons: order.filter((r) => m.reasons.has(r)),
    };
  });
}

export interface NewOrganizationInput {
  /** Field → text, as the form has it (the same fields as editing). */
  values: Partial<Record<OrganizationField, string>>;
  /** The rep: a user id, null for nobody, or left out for the person adding it. */
  assignedRepId?: string | null;
  /** True once the person has seen the possible duplicates and still wants to add it. */
  acknowledgeDuplicates?: boolean;
  /**
   * "Add organization from this call" on Review (unit 2.2): the call (its id
   * in `calls`) to attach to the new lead, which resolves its Review item.
   */
  fromCallId?: string | null;
}

/**
 * "Add organization" (unit 1.7): every approved user adds an organization by
 * hand, with its lead at status New and a timeline entry "Added by X".
 *
 * Rep: the person adding it unless they choose otherwise. Choosing someone
 * else, or nobody, is assigning, so it needs `canAssignReps` (admins, and
 * reps an admin has allowed to); a plain rep adds organizations for
 * themselves only. The rep must be an approved user.
 *
 * Fields are read with the record's edit rules (`parseNewOrganization`: name
 * required, the phone normalised as on import, emails and EIN checked). If it
 * looks like an organization already in the CRM (same EIN, same name and
 * domain, or same phone), nothing is created and the matches come back so the
 * form can warn; sending it again with `acknowledgeDuplicates` adds it anyway.
 * A warning, never a block: two organizations may share a phone.
 *
 * From a call (`fromCallId`, unit 2.2): only an admin or the rep who made or
 * took the call (src/server/call-review.ts checks, before the duplicate check
 * and again under its locks). The call is attached to the new lead in the
 * same transaction, exactly as "Attach to lead" does (its disposition
 * applies), and its Review item is resolved; if someone sorted the call out
 * meanwhile, nothing is created.
 */
export async function createOrganization(input: NewOrganizationInput): Promise<CreateOrganizationResult> {
  const user = await requireUser();
  const db = await getDb();
  if (!input || typeof input !== "object") throw new InvalidInputError("Fill in the organization's name first.");
  const parsed = parseNewOrganization(input.values);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const fromCallId = input.fromCallId ?? null;
  if (fromCallId !== null) {
    if (typeof fromCallId !== "string") throw new InvalidInputError("That call isn't one on Review.");
    await assertCallCanBeSortedOut(db, user, fromCallId);
  }

  const repId = input.assignedRepId === undefined ? user.id : input.assignedRepId;
  if (repId !== user.id && !canAssignReps(user)) {
    throw new ForbiddenError(
      "You can add organizations for yourself only. An admin, or someone allowed to assign reps, can give them to someone else.",
    );
  }
  if (repId !== null) {
    if (typeof repId !== "string" || !isUuid(repId)) throw new InvalidInputError("Choose a rep from the list.");
    const [rep] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, repId), eq(users.status, "approved")))
      .limit(1);
    if (!rep) throw new InvalidInputError("Only approved team members can be assigned organizations.");
  }
  // The call is attached as its person attaches it: only to a lead they may see.
  if (fromCallId !== null && !canViewLead(user, repId)) {
    throw new InvalidInputError(
      "To attach the call, add the organization for yourself or leave it unassigned. It can be given to another rep afterwards.",
    );
  }

  const org = parsed.organization as Partial<Record<OrganizationField, ParsedValue>>;
  const lead = parsed.lead as Partial<Record<OrganizationField, ParsedValue>>;
  const name = String(org.name);
  if (!input.acknowledgeDuplicates) {
    const duplicates = await findDuplicateOrganizations(db, user, {
      name,
      ein: (org.ein as string | null | undefined) ?? null,
      domain: (org.domain as string | null | undefined) ?? null,
      phone: (lead.phone as string | null | undefined) ?? null,
    });
    if (duplicates.length) return { state: "duplicates", duplicates };
  }

  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(organizations)
      .values({ ...(org as Partial<typeof organizations.$inferInsert>), name, assignedRepId: repId })
      .returning({ id: organizations.id });
    const [newLead] = await tx
      .insert(leads)
      .values({
        ...(lead as Partial<typeof leads.$inferInsert>),
        organizationId: row.id,
        status: "new",
        assignedRepId: repId,
      })
      .returning({ id: leads.id });
    const [history] = await tx
      .insert(leadStatusHistory)
      .values({
        leadId: newLead.id,
        kind: "status_change",
        fromStatus: null,
        toStatus: "new",
        source: "manual",
        changedById: user.id,
        note: `Added by ${displayName(user)}.`,
        // Rows written in one transaction share its start time (`now()`); with
        // a call attached in this transaction, "Added by" must still come first
        // on the timeline, so it is dated just before.
        ...(fromCallId ? { createdAt: sql<Date>`now() - interval '1 millisecond'` } : {}),
      })
      .returning();
    const callChanges = fromCallId ? await attachCallToNewLeadInTx(tx, user, fromCallId, newLead.id) : [];
    return { organizationId: row.id, leadId: newLead.id, history, callChanges };
  });

  // Open screens of whoever may see it pick it up (the rep didn't change, so
  // nobody is told to hide it).
  const result = await publishAppliedChange(db, user, created.leadId, {
    previousAssignedRepId: repId,
    row: created.history,
  });
  if (!fromCallId) return { state: "created", organizationId: created.organizationId, name, lead: result.lead };
  const afterCall = await publishAttachedCall(db, user, created.callChanges);
  return {
    state: "created",
    organizationId: created.organizationId,
    name,
    lead: afterCall ?? result.lead,
    attachedCall: true,
  };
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
