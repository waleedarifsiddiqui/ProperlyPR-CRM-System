import { and, count, desc, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, reviewItems, users } from "@/db/schema";
import { REVIEW_REASON_LABELS, type ReviewGroup, type ReviewItemView, type ReviewReason } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import { requireUser, type CurrentUser } from "@/server/auth";
import { CALL_REVIEW_REASONS, isCallAgentItem, isCallReviewReason, loadCallViews } from "./call-review";
import { ForbiddenError, NotFoundError } from "./errors";
import { displayName } from "./leads";

/**
 * Review (unit 1.4, extended in 1.7): unresolved review items grouped by
 * reason, each linked to its lead, "Mark resolved", and a filter by reason.
 *
 * Who sees what: admins see every unresolved item. Reps see items on leads
 * they can see (their own and unassigned ones); items without a lead (CSV
 * rows that weren't imported) are for admins. Items on deleted organizations
 * or leads are left out.
 *
 * Calls that matched no lead, or several (`unmatched_call`, `multi_match_call`,
 * created by the JustCall webhook, unit 2.1), have no lead. They are for
 * admins and for the rep who made or took the call: `details.agentUserId` is
 * the CRM user whose email is the JustCall agent's (null for an unknown agent,
 * whose items are admins' only). User decision 2026-12-19: "unmatched calls go
 * for an admin and rep to sort out."
 *
 * Who resolves: an admin, or the rep the lead is assigned to; for those call
 * items, an admin or that rep.
 *
 * Unit 2.2: call items carry the call itself (`ReviewItemView.call`, read by
 * `loadCallViews` in src/server/call-review.ts), and that module has the
 * actions that sort them out (attach to a lead, add an organization, wrong
 * number). "Mark resolved" here stays available for every item.
 */

const PER_REASON = 100;

export { CALL_REVIEW_REASONS };

const callReasonList = sql.raw(CALL_REVIEW_REASONS.map((r) => `'${r}'`).join(", "));

function visibleTo(user: CurrentUser): SQL {
  const notDeleted = and(
    or(isNull(reviewItems.leadId), isNull(leads.deletedAt)),
    or(isNull(organizations.id), isNull(organizations.deletedAt)),
  )!;
  if (user.role === "admin") return and(isNull(reviewItems.resolvedAt), notDeleted)!;
  return and(
    isNull(reviewItems.resolvedAt),
    notDeleted,
    or(
      and(
        sql`${reviewItems.leadId} is not null`,
        or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)),
      ),
      and(
        isNull(reviewItems.leadId),
        sql`${reviewItems.reason} in (${callReasonList})`,
        sql`${reviewItems.details} ->> 'agentUserId' = ${user.id}`,
      ),
    ),
  )!;
}

function canResolve(
  user: CurrentUser,
  assignedRepId: string | null,
  item: { leadId: string | null; reason: string; details: Record<string, unknown> | null },
): boolean {
  return user.role === "admin" || (assignedRepId !== null && assignedRepId === user.id) || isCallAgentItem(user, item);
}

/**
 * What a person may read of an item's details. A shared-phone item names the
 * other organizations with that number, which may be another rep's; reps get
 * only how many there are, never their names. A call that matched several
 * leads lists them by id for admins; a rep gets how many there were, since
 * some may be another rep's (the Review screen for calls is unit 2.2).
 */
function detailsFor(user: CurrentUser, reason: string, details: Record<string, unknown>): Record<string, unknown> {
  if (user.role === "admin") return details;
  if (reason === "multi_match_call") {
    const ids = Array.isArray(details.candidateLeadIds) ? details.candidateLeadIds : [];
    const { candidateLeadIds: _hidden, ...rest } = details;
    void _hidden;
    return { ...rest, candidateLeadIds: [], candidateCount: Number(details.candidateCount ?? ids.length) };
  }
  if (reason !== "duplicate_phone") return details;
  const names = Array.isArray(details.organizations) ? details.organizations : [];
  const { organizations: _hidden, ...rest } = details;
  void _hidden;
  return { ...rest, organizations: [], otherCount: Number(details.otherCount ?? names.length) };
}

/** The organization of an item: its own, or its lead's. */
const itemOrganizationId = sql`coalesce(${reviewItems.organizationId}, ${leads.organizationId})`;

/** A reason from the URL (`?reason=`), or null for anything else. */
export function parseReviewReason(value: unknown): ReviewReason | null {
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" && Object.prototype.hasOwnProperty.call(REVIEW_REASON_LABELS, text)
    ? (text as ReviewReason)
    : null;
}

/**
 * Unresolved items the person may see, grouped by reason. With `reason`
 * (unit 1.7, the filter chips) only that group is loaded; `counts` always
 * has every reason's count, for the chips.
 */
export async function listReviewItems(filter: { reason?: ReviewReason | null } = {}): Promise<{
  groups: ReviewGroup[];
  total: number;
  counts: { reason: ReviewReason; label: string; total: number }[];
  reason: ReviewReason | null;
}> {
  const user = await requireUser();
  const db = await getDb();
  const where = visibleTo(user);
  const chosen = filter.reason && parseReviewReason(filter.reason);

  const totals = await db
    .select({ reason: reviewItems.reason, n: count() })
    .from(reviewItems)
    .leftJoin(leads, eq(reviewItems.leadId, leads.id))
    .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
    .where(where)
    .groupBy(reviewItems.reason);
  const order = Object.keys(REVIEW_REASON_LABELS);
  const counts = totals
    .filter((t) => t.n > 0)
    .map((t) => ({ reason: t.reason, label: REVIEW_REASON_LABELS[t.reason], total: t.n }))
    .sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason));

  const groups = await Promise.all(
    totals
      .filter((t) => t.n > 0 && (!chosen || t.reason === chosen))
      .map(async (t): Promise<ReviewGroup> => {
        const rows = await db
          .select({
            id: reviewItems.id,
            reason: reviewItems.reason,
            leadId: reviewItems.leadId,
            organizationId: organizations.id,
            organizationName: organizations.name,
            assignedRepId: leads.assignedRepId,
            repName: users.name,
            repEmail: users.email,
            details: reviewItems.details,
            createdAt: reviewItems.createdAt,
          })
          .from(reviewItems)
          .leftJoin(leads, eq(reviewItems.leadId, leads.id))
          .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
          .leftJoin(users, eq(leads.assignedRepId, users.id))
          .where(and(where, eq(reviewItems.reason, t.reason)))
          .orderBy(desc(reviewItems.createdAt), sql`${organizations.name} asc nulls last`, desc(reviewItems.id))
          .limit(PER_REASON);
        // Calls with no single lead show the call itself (unit 2.2).
        const callViews = await loadCallViews(db, user, rows);
        return {
          reason: t.reason,
          label: REVIEW_REASON_LABELS[t.reason],
          total: t.n,
          items: rows.map((r) => {
            const view = toView(user, r);
            return isCallReviewReason(r.reason) ? { ...view, call: callViews.get(r.id) ?? null } : view;
          }),
        };
      }),
  );
  groups.sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason));
  return { groups, total: groups.reduce((n, g) => n + g.total, 0), counts, reason: chosen || null };
}

function toView(
  user: CurrentUser,
  r: {
    id: string;
    reason: ReviewItemView["reason"];
    leadId: string | null;
    organizationId: string | null;
    organizationName: string | null;
    assignedRepId: string | null;
    repName: string | null;
    repEmail: string | null;
    details: Record<string, unknown> | null;
    createdAt: Date;
  },
): ReviewItemView {
  return {
    id: r.id,
    reason: r.reason,
    leadId: r.leadId,
    organizationId: r.organizationId,
    organizationName: r.organizationName,
    assignedRepName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
    details: detailsFor(user, r.reason, r.details ?? {}),
    createdAt: r.createdAt.toISOString(),
    canResolve: canResolve(user, r.assignedRepId, r),
  };
}

/**
 * The unresolved items on one organization (or its leads) that this person
 * may see, newest first, for the organization record (unit 1.5). Same rules
 * as Review. Callers have already checked the session (`requireUser()`).
 */
export async function reviewItemsForOrganization(
  db: Database,
  user: CurrentUser,
  organizationId: string,
): Promise<ReviewItemView[]> {
  const rows = await db
    .select({
      id: reviewItems.id,
      reason: reviewItems.reason,
      leadId: reviewItems.leadId,
      organizationId: organizations.id,
      organizationName: organizations.name,
      assignedRepId: leads.assignedRepId,
      repName: users.name,
      repEmail: users.email,
      details: reviewItems.details,
      createdAt: reviewItems.createdAt,
    })
    .from(reviewItems)
    .leftJoin(leads, eq(reviewItems.leadId, leads.id))
    .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .where(and(visibleTo(user), eq(organizations.id, organizationId)))
    .orderBy(desc(reviewItems.createdAt), desc(reviewItems.id))
    .limit(50);
  return rows.map((r) => toView(user, r));
}

/** Marks one item resolved. Admins, or the rep the item's lead is assigned to. */
export async function resolveReviewItem(itemId: string): Promise<{ id: string }> {
  const user = await requireUser();
  const db = await getDb();
  const gone = "That item was already resolved or no longer exists.";
  if (!isUuid(itemId)) throw new NotFoundError(gone);
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select({
        id: reviewItems.id,
        resolvedAt: reviewItems.resolvedAt,
        leadId: reviewItems.leadId,
        reason: reviewItems.reason,
        details: reviewItems.details,
        assignedRepId: leads.assignedRepId,
        leadDeletedAt: leads.deletedAt,
        organizationDeletedAt: organizations.deletedAt,
      })
      .from(reviewItems)
      .leftJoin(leads, eq(reviewItems.leadId, leads.id))
      .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
      .where(eq(reviewItems.id, itemId))
      .for("update", { of: reviewItems })
      .limit(1);
    // Items on deleted organizations or leads aren't on Review, so they can't be resolved either.
    if (!item || item.resolvedAt || item.leadDeletedAt || item.organizationDeletedAt) throw new NotFoundError(gone);
    if (!canResolve(user, item.assignedRepId, item)) {
      throw new ForbiddenError(
        item.leadId
          ? "Only an admin or the rep this lead is assigned to can resolve it."
          : "Only an admin, or the rep who made or took this call, can resolve it.",
      );
    }
    await tx
      .update(reviewItems)
      .set({ resolvedAt: new Date(), resolvedById: user.id, updatedAt: new Date() })
      .where(eq(reviewItems.id, itemId));
    return { id: itemId };
  });
}
