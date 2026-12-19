import { and, asc, count, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import { leads, organizations, users } from "@/db/schema";
import { isUuid, PAGE_SIZE } from "@/lib/lead-query";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { NotFoundError } from "./errors";
import { displayName } from "./leads";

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
