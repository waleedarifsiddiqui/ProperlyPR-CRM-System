import { and, asc, count, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, reviewItems, users } from "@/db/schema";
import {
  REVIEW_REASON_LABELS,
  type DncMarkView,
  type DuplicatePairView,
  type ReviewGroup,
  type ReviewItemView,
  type ReviewMatchView,
  type ReviewReason,
} from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import { DNC_PROPAGATION_SOURCE } from "@/lib/outreach";
import { addDays, easternDate, formatEasternMoment } from "@/lib/time";
import { requireUser, type CurrentUser } from "@/server/auth";
import { CALL_REVIEW_REASONS, isCallAgentItem, isCallReviewReason, loadCallViews } from "./call-review";
import { loadDuplicatePairViews, pairOutsideTrashSql } from "./duplicates";
import { dismissEmailInTx, EMAIL_UNMATCHED, loadEmailReviewViews } from "./email-replies";
import { audit } from "./audit";
import { ForbiddenError, NotFoundError } from "./errors";
import { DNC_CALL_REASON } from "./justcall";
import { canEditLeadWork, canViewLead } from "./lead-access";
import { applyLeadChangeInTx, displayName, publishAppliedChange } from "./leads";
import { DNC_PHONE_REASON, hasOpenDncPhoneItem } from "./outreach";
import { phoneHolders } from "./contact-store";

/** Unit 2.12: the CRM couldn't take a lead out of JustCall or Instantly (src/server/outreach-removals.ts). */
const REMOVAL_FAILED_REASON = "removal_failed" as const;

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
 * Unit 2.11: `dnc_call` items (JustCall reported a call with a do-not-call
 * lead, src/server/justcall.ts) are for admins only: reps don't see them,
 * here or on the organization record, and can't resolve them. Resolving one
 * writes a timeline note on the lead saying who did.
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
    // Unit 3.4a: a possible-duplicate pair leaves Review while either organization is in Trash.
    pairOutsideTrashSql(),
  )!;
  // Unit 2.12: a failed removal stays on Review when its lead is in Trash: it
  // may still be in JustCall or a campaign. Admins only.
  if (user.role === "admin") {
    return and(isNull(reviewItems.resolvedAt), or(notDeleted, eq(reviewItems.reason, REMOVAL_FAILED_REASON)))!;
  }
  return and(
    isNull(reviewItems.resolvedAt),
    notDeleted,
    // Unit 2.11: calls with do-not-call leads are for admins only; so are failed removals (unit 2.12).
    ne(reviewItems.reason, DNC_CALL_REASON),
    ne(reviewItems.reason, REMOVAL_FAILED_REASON),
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
  item: { leadId: string | null; reason: string; details: Record<string, unknown> | null; pairLowId?: string | null },
): boolean {
  // Unit 3.4a: a possible-duplicate pair is closed with "Not a duplicate" (src/server/duplicates.ts), or by merge (3.4b).
  if (item.pairLowId) return false;
  if (user.role === "admin") return true;
  // Unit 2.11: resolving a call with a do-not-call lead is an admin's action.
  if (item.reason === DNC_CALL_REASON || item.reason === REMOVAL_FAILED_REASON) return false;
  return (assignedRepId !== null && assignedRepId === user.id) || isCallAgentItem(user, item);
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
  if (reason === "possible_duplicate") {
    // The matches go out as `ReviewItemView.matches` (2.3c) and the pair as
    // `ReviewItemView.duplicate` (3.4a), redacted per person; the other
    // organization's id, and who last saved it, are not for a rep.
    const { matches: _hidden, otherOrganizationId: _other, signalsAddedByName: _by, ...rest } = details;
    void _hidden;
    void _other;
    void _by;
    return rest;
  }
  if (reason !== "duplicate_phone" && reason !== "dnc_phone") return details;
  const names = Array.isArray(details.organizations) ? details.organizations : [];
  // Unit 2.4b: which lead was marked do not call, and by whom, goes out as
  // `ReviewItemView.dncMark`, redacted per person.
  const {
    organizations: _hidden,
    markedLeadId: _lead,
    markedOrganizationId: _org,
    markedById: _by,
    markedByName: _byName,
    ...rest
  } = details;
  void _hidden;
  void _lead;
  void _org;
  void _by;
  void _byName;
  return { ...rest, organizations: [], otherCount: Number(details.otherCount ?? names.length) };
}

type ItemRow = {
  id: string;
  reason: ReviewItemView["reason"];
  leadId: string | null;
  organizationId: string | null;
  organizationName: string | null;
  assignedRepId: string | null;
  repName: string | null;
  repEmail: string | null;
  leadDoNotCall: boolean | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
  pairLowId: string | null;
  pairHighId: string | null;
};

/**
 * Unit 2.3c: the organizations a `dnc_phone` or `possible_duplicate` item
 * points at, as this person may see them.
 *
 * - `dnc_phone`: the do-not-call leads (outside Trash) that have the item's
 *   number now, so an admin sees which one it is, and a lead cleared or moved
 *   to Trash since drops out (the item still pauses outreach until resolved).
 * - `possible_duplicate`: the organizations stored when it was added.
 *
 * For a rep, another rep's organization is `visible: false` with no name or
 * id (the 1.7 rule: "a do-not-call lead assigned to another rep").
 */
async function loadMatchViews(db: Database, user: CurrentUser, rows: ItemRow[]): Promise<Map<string, ReviewMatchView[]>> {
  const out = new Map<string, ReviewMatchView[]>();
  const hidden: ReviewMatchView = { visible: false, organizationId: null, leadId: null, name: null, reasons: [] };

  const dncRows = rows.filter((r) => r.reason === "dnc_phone" && typeof r.details?.phone === "string");
  const phones = [...new Set(dncRows.map((r) => String(r.details!.phone)))];
  if (phones.length) {
    // Unit 3.10 (several-contacts.md 6): a do-not-call lead holds every one of its contacts' numbers.
    const pairs = await phoneHolders(db, phones);
    const holderIds = [...new Set(pairs.map((p) => p.leadId))];
    const leadRows = holderIds.length
      ? await db
      .select({
        leadId: leads.id,
        organizationId: organizations.id,
        name: organizations.name,
        assignedRepId: leads.assignedRepId,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(
        and(
          inArray(leads.id, holderIds),
          eq(leads.doNotCall, true),
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
        ),
      )
      .orderBy(asc(organizations.createdAt), asc(leads.id))
      : [];
    const found = leadRows.flatMap((l) => pairs.filter((p) => p.leadId === l.leadId).map((p) => ({ ...l, phone: p.phone })));
    for (const r of dncRows) {
      const matches = found
        .filter((f) => f.phone === r.details!.phone && f.leadId !== r.leadId)
        .slice(0, 10)
        .map((f): ReviewMatchView =>
          canViewLead(user, f.assignedRepId)
            ? { visible: true, organizationId: f.organizationId, leadId: f.leadId, name: f.name, reasons: [] }
            : hidden,
        );
      out.set(r.id, matches);
    }
  }

  const dupRows = rows.filter((r) => r.reason === "possible_duplicate" && Array.isArray(r.details?.matches));
  const stored = (r: ItemRow) =>
    (r.details!.matches as unknown[]).filter(
      (m): m is { organizationId: string; name: string; reasons: unknown } =>
        Boolean(m) && typeof (m as { organizationId?: unknown }).organizationId === "string" && isUuid((m as { organizationId: string }).organizationId),
    );
  const orgIds = [...new Set(dupRows.flatMap((r) => stored(r).map((m) => m.organizationId)))];
  if (orgIds.length) {
    const orgRows = await db
      .select({ id: organizations.id, name: organizations.name, assignedRepId: organizations.assignedRepId })
      .from(organizations)
      .where(inArray(organizations.id, orgIds));
    const leadRows = await db
      .select({ id: leads.id, organizationId: leads.organizationId, assignedRepId: leads.assignedRepId })
      .from(leads)
      .where(and(inArray(leads.organizationId, orgIds), isNull(leads.deletedAt)))
      .orderBy(asc(leads.createdAt), asc(leads.id));
    const orgById = new Map(orgRows.map((o) => [o.id, o]));
    for (const r of dupRows) {
      const views: ReviewMatchView[] = [];
      for (const m of stored(r)) {
        const org = orgById.get(m.organizationId);
        if (!org) continue;
        const orgLeads = leadRows.filter((l) => l.organizationId === org.id);
        // The leads' rule: a rep never learns another rep's organization.
        const visible = canViewLead(user, org.assignedRepId) && orgLeads.every((l) => canViewLead(user, l.assignedRepId));
        const reasons = (Array.isArray(m.reasons) ? m.reasons : []).filter(
          (x): x is "ein" | "name_domain" => x === "ein" || x === "name_domain",
        );
        views.push(
          visible
            ? { visible: true, organizationId: org.id, leadId: orgLeads[0]?.id ?? null, name: org.name, reasons }
            : { ...hidden, reasons },
        );
      }
      out.set(r.id, views);
    }
  }
  return out;
}

/**
 * Unit 2.4b: for `dnc_phone` items created because another lead with the
 * same phone was marked do not call, that lead and who marked it, as this
 * person may see them. A rep never learns another rep's organization or who
 * marked it. Unit 2.4d: the same for items created because a lead that was
 * already do not call was given the phone (`cause: "phone_change"`), and who
 * gave it.
 */
async function loadDncMarkViews(
  db: Database,
  user: CurrentUser,
  rows: ItemRow[],
  now: Date = new Date(),
): Promise<Map<string, DncMarkView>> {
  const out = new Map<string, DncMarkView>();
  const marked = rows.filter(
    (r) =>
      r.reason === DNC_PHONE_REASON &&
      r.details?.source === DNC_PROPAGATION_SOURCE &&
      typeof r.details.markedLeadId === "string" &&
      isUuid(r.details.markedLeadId),
  );
  if (!marked.length) return out;
  const found = await db
    .select({
      leadId: leads.id,
      assignedRepId: leads.assignedRepId,
      name: organizations.name,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(inArray(leads.id, [...new Set(marked.map((r) => String(r.details!.markedLeadId)))]));
  const byId = new Map(found.map((f) => [f.leadId, f]));
  const today = easternDate(now);
  for (const r of marked) {
    const d = r.details!;
    const lead = byId.get(String(d.markedLeadId));
    // The leads' rule, whether or not it is in Trash now: another rep's lead
    // is never named to a rep.
    const visible = Boolean(lead && canViewLead(user, lead.assignedRepId));
    const at = typeof d.markedAt === "string" && !Number.isNaN(Date.parse(d.markedAt)) ? d.markedAt : r.createdAt.toISOString();
    const markedDay = easternDate(new Date(at));
    const via = d.markedVia === "import" || d.markedVia === "justcall" || d.markedVia === "n8n" ? d.markedVia : "manual";
    out.set(r.id, {
      visible,
      name: visible ? lead!.name : null,
      leadId: visible ? lead!.leadId : null,
      byName: visible && typeof d.markedByName === "string" ? d.markedByName : null,
      via,
      // Unit 2.4d; items from before it have no `cause` and came from a mark.
      cause: d.cause === "phone_change" ? "phone_change" : "mark",
      at,
      day: markedDay === today ? "today" : markedDay === addDays(today, -1) ? "yesterday" : null,
    });
  }
  return out;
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
export async function listReviewItems(filter: { reason?: ReviewReason | null; item?: string | null } = {}): Promise<{
  groups: ReviewGroup[];
  total: number;
  counts: { reason: ReviewReason; label: string; total: number }[];
  reason: ReviewReason | null;
}> {
  const user = await requireUser();
  const db = await getDb();
  const where = visibleTo(user);
  let chosen = filter.reason && parseReviewReason(filter.reason);
  // --- Unit 8.2 (rep-workflow-fixes.md section 2, 2E): one specific item (`?item=<id>`, "Open review item"
  // from the decision list), under the same visibility; an item the person can't see lists nothing.
  const itemId = isUuid(filter.item) ? filter.item : null;
  if (itemId) {
    const [found] = await db
      .select({ reason: reviewItems.reason })
      .from(reviewItems)
      .leftJoin(leads, eq(reviewItems.leadId, leads.id))
      .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
      .where(and(where, eq(reviewItems.id, itemId)))
      .limit(1);
    if (!found) return { groups: [], total: 0, counts: [], reason: null };
    chosen = found.reason;
  }
  // --- end unit 8.2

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
          .select(itemColumns)
          .from(reviewItems)
          .leftJoin(leads, eq(reviewItems.leadId, leads.id))
          .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
          .leftJoin(users, eq(leads.assignedRepId, users.id))
          .where(and(where, eq(reviewItems.reason, t.reason), itemId ? eq(reviewItems.id, itemId) : undefined))
          .orderBy(desc(reviewItems.createdAt), sql`${organizations.name} asc nulls last`, desc(reviewItems.id))
          .limit(PER_REASON);
        // Calls with no single lead show the call itself (unit 2.2).
        // Emails that matched no lead show the email (unit 5.4; admins only).
        const [callViews, matchViews, markViews, emailViews, pairViews] = await Promise.all([
          loadCallViews(db, user, rows),
          loadMatchViews(db, user, rows),
          loadDncMarkViews(db, user, rows),
          user.role === "admin" ? loadEmailReviewViews(db, rows) : Promise.resolve(new Map()),
          loadDuplicatePairViews(db, user, rows),
        ]);
        return {
          reason: t.reason,
          label: REVIEW_REASON_LABELS[t.reason],
          total: itemId ? rows.length : t.n,
          items: rows.map((r) => {
            const view = toView(user, r, matchViews.get(r.id), markViews.get(r.id), pairViews.get(r.id));
            if (r.reason === EMAIL_UNMATCHED) return { ...view, email: emailViews.get(r.id) ?? null };
            return isCallReviewReason(r.reason) ? { ...view, call: callViews.get(r.id) ?? null } : view;
          }),
        };
      }),
  );
  groups.sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason));
  return { groups, total: groups.reduce((n, g) => n + g.total, 0), counts, reason: chosen || null };
}

const itemColumns = {
  id: reviewItems.id,
  reason: reviewItems.reason,
  leadId: reviewItems.leadId,
  organizationId: organizations.id,
  organizationName: organizations.name,
  assignedRepId: leads.assignedRepId,
  repName: users.name,
  repEmail: users.email,
  leadDoNotCall: leads.doNotCall,
  details: reviewItems.details,
  createdAt: reviewItems.createdAt,
  pairLowId: reviewItems.pairLowId,
  pairHighId: reviewItems.pairHighId,
};

function toView(
  user: CurrentUser,
  r: ItemRow,
  matches?: ReviewMatchView[],
  dncMark?: DncMarkView,
  duplicate?: DuplicatePairView,
): ReviewItemView {
  const view: ReviewItemView = {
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
  if (matches) view.matches = matches;
  if (dncMark) view.dncMark = dncMark;
  if (duplicate) view.duplicate = duplicate;
  if (r.reason === "dnc_phone" && r.leadId) {
    // "Mark do not call" from the item: the record's own rule (unit 1.6).
    view.canMarkDoNotCall = !r.leadDoNotCall && canEditLeadWork(user, r.assignedRepId);
  }
  return view;
}

/**
 * The unresolved items on one organization (or its leads) that this person
 * may see, newest first, for the organization record (unit 1.5). Same rules
 * as Review. Callers have already checked the session (`requireUser()`).
 * Unit 3.4a: a possible-duplicate pair item is listed on both organizations
 * of the pair, to whoever may see it on Review.
 */
export async function reviewItemsForOrganization(
  db: Database,
  user: CurrentUser,
  organizationId: string,
): Promise<ReviewItemView[]> {
  const rows = await db
    .select(itemColumns)
    .from(reviewItems)
    .leftJoin(leads, eq(reviewItems.leadId, leads.id))
    .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .where(
      and(
        visibleTo(user),
        or(eq(organizations.id, organizationId), eq(reviewItems.pairLowId, organizationId), eq(reviewItems.pairHighId, organizationId)),
      ),
    )
    .orderBy(desc(reviewItems.createdAt), desc(reviewItems.id))
    .limit(50);
  const [matchViews, markViews, pairViews] = await Promise.all([
    loadMatchViews(db, user, rows),
    loadDncMarkViews(db, user, rows),
    loadDuplicatePairViews(db, user, rows),
  ]);
  return rows.map((r) => toView(user, r, matchViews.get(r.id), markViews.get(r.id), pairViews.get(r.id)));
}

/**
 * Run 4 (slide-over.md rule 1): `reviewItemsForOrganization` for the signed-in
 * person, so the slide-over shows the organization's "Needs review" items as
 * the full record does.
 */
export async function getOrganizationReviewItems(organizationId: string): Promise<ReviewItemView[]> {
  const user = await requireUser();
  if (!isUuid(organizationId)) return [];
  return reviewItemsForOrganization(await getDb(), user, organizationId);
}

/**
 * Marks one item resolved. Admins, or the rep the item's lead is assigned to.
 *
 * Unit 2.3c: resolving a `dnc_phone` item is what lifts the outreach pause on
 * its lead (src/server/outreach.ts), so it also writes a timeline note saying
 * who lifted it, bumps the lead's version and publishes `lead.changed`, and
 * open screens show the Call and Email links again.
 *
 * Unit 2.11: a `dnc_call` item is resolved by admins only (a rep gets
 * ForbiddenError); it writes a timeline note naming the admin, bumps the
 * version and publishes `lead.changed`. The lead stays do not call.
 */
export async function resolveReviewItem(itemId: string): Promise<{ id: string }> {
  const user = await requireUser();
  const db = await getDb();
  const gone = "That item was already resolved or no longer exists.";
  if (!isUuid(itemId)) throw new NotFoundError(gone);
  const outcome = await db.transaction(async (tx) => {
    // A `dnc_phone` item changes its lead: lock the lead before the item, the
    // order every lead writer uses (applyLeadChangeInTx resolves these items
    // under the lead's lock when the lead is marked do not call).
    const [peek] = await tx
      .select({ leadId: reviewItems.leadId, reason: reviewItems.reason })
      .from(reviewItems)
      .where(eq(reviewItems.id, itemId))
      .limit(1);
    if ((peek?.reason === DNC_PHONE_REASON || peek?.reason === DNC_CALL_REASON) && peek.leadId) {
      await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, peek.leadId)).for("update");
    }
    const [item] = await tx
      .select({
        id: reviewItems.id,
        resolvedAt: reviewItems.resolvedAt,
        leadId: reviewItems.leadId,
        reason: reviewItems.reason,
        details: reviewItems.details,
        pairLowId: reviewItems.pairLowId,
        assignedRepId: leads.assignedRepId,
        leadDeletedAt: leads.deletedAt,
        organizationDeletedAt: organizations.deletedAt,
        organizationId: organizations.id,
        organizationName: organizations.name,
      })
      .from(reviewItems)
      .leftJoin(leads, eq(reviewItems.leadId, leads.id))
      .leftJoin(organizations, eq(organizations.id, itemOrganizationId))
      .where(eq(reviewItems.id, itemId))
      .for("update", { of: reviewItems })
      .limit(1);
    // Items on deleted organizations or leads aren't on Review, so they can't be resolved either.
    // Unit 2.12: except a failed removal, which stays on Review (admins) for a lead in Trash.
    const inTrash = Boolean(item?.leadDeletedAt || item?.organizationDeletedAt) && item?.reason !== REMOVAL_FAILED_REASON;
    if (!item || item.resolvedAt || inTrash) throw new NotFoundError(gone);
    if (!canResolve(user, item.assignedRepId, item)) {
      throw new ForbiddenError(
        item.pairLowId
          ? "Use \"Not a duplicate\" on this item: it remembers the pair so it isn't raised again."
          : item.reason === DNC_CALL_REASON || item.reason === REMOVAL_FAILED_REASON
          ? "Only an admin can resolve this item."
          : item.leadId
            ? "Only an admin or the rep this lead is assigned to can resolve it."
            : "Only an admin, or the rep who made or took this call, can resolve it.",
      );
    }
    await tx
      .update(reviewItems)
      .set({ resolvedAt: new Date(), resolvedById: user.id, updatedAt: new Date() })
      .where(eq(reviewItems.id, itemId));
    // Unit 6.3 (done rule platform.md 7).
    await audit(tx, {
      actor: user,
      action: "review_item.resolved",
      target: {
        type: "review_item",
        id: item.id,
        label: `${REVIEW_REASON_LABELS[item.reason] ?? item.reason}${item.organizationName ? `: ${item.organizationName}` : ""}`,
      },
      before: { resolvedAt: null },
      after: { resolvedAt: new Date() },
      details: { reason: item.reason, leadId: item.leadId, organizationId: item.organizationId },
    });
    // Unit 5.4: dismissing an email that matched no lead clears its text.
    if (item.reason === EMAIL_UNMATCHED) await dismissEmailInTx(tx, itemId, user.id);
    const name = displayName(user);
    if (item.reason === DNC_CALL_REASON && item.leadId) {
      // Unit 2.11: who resolved it goes on the lead's timeline. Nothing else
      // changes: the lead stays do not call.
      const applied = await applyLeadChangeInTx(tx, user, item.leadId, (lead) => ({
        set: {},
        history: {
          kind: "note",
          fromStatus: lead.status,
          toStatus: lead.status,
          source: "manual",
          note: `${name} resolved the Review item "${REVIEW_REASON_LABELS.dnc_call}" for a call on ${
            typeof item.details?.at === "string" ? formatEasternMoment(item.details.at) : "an earlier date"
          }. The lead is still do not call.`,
        },
      }));
      return { leadId: item.leadId, applied };
    }
    if (item.reason !== DNC_PHONE_REASON || !item.leadId) return { leadId: null, applied: null };

    const stillOpen = await hasOpenDncPhoneItem(tx, item.leadId);
    const applied = await applyLeadChangeInTx(tx, user, item.leadId, (lead) => ({
      set: {},
      history: {
        kind: "note",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "manual",
        note: lead.doNotCall
          ? `${name} resolved the Review item "Phone matches a do-not-call lead". The lead is do not call itself, so it still can't be contacted.`
          : stillOpen
            ? `${name} resolved a Review item "Phone matches a do-not-call lead". Another one is still open, so outreach stays paused.`
            : `${name} resolved the Review item "Phone matches a do-not-call lead". Outreach is no longer paused.`,
      },
    }));
    return { leadId: item.leadId, applied };
  });
  if (outcome.leadId && outcome.applied) await publishAppliedChange(db, user, outcome.leadId, outcome.applied);
  return { id: itemId };
}
