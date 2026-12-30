import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leads, notifications, organizations, reviewItems, users } from "@/db/schema";
import type { ReviewReason } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import {
  callNotificationLabel,
  NOTIFICATION_ROW_LIMIT,
  reviewItemHref,
  type LeadNotification,
  type LeadNotifications,
} from "@/lib/notifications";
import { requireUser } from "@/server/auth";
import { NotFoundError } from "./errors";
import { publishNotificationsChanged } from "./events";
import { canViewLead, type Viewer } from "./lead-access";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Notifications (unit 3.2a; done rules `docs/done/notifications.md`;
 * docs/architecture.md, "Notifications (unit 3.2a)").
 *
 * Writing (rule 1): only inside the transaction that made the change, so a
 * notification exists if and only if the change committed:
 * - `notifyLeadsAssignedInTx`: a lead was given to someone by another person
 *   (rule 1(a)). `applyLeadChangeInTx` (every change to an existing lead's
 *   rep), the CSV import's new leads and "Add organization" call it. A person
 *   taking a lead for themselves, and a call claiming a lead for the rep who
 *   made it, notify nobody.
 * - `insertReviewItemsInTx` / `notifyReviewItemsInTx`: a Review item was
 *   added on a lead that has a rep and isn't in Trash (rule 1(b)); that rep is
 *   told. Items with no lead (an Instantly email that matched no lead, a CSV
 *   row that wasn't imported) notify nobody here.
 * - `notifyUnmatchedCallInTx`: a JustCall call matched no lead or several
 *   (rule 1(b) as rewritten, rule 8); the rep who made or took it is told,
 *   with no lead on the notification (it opens the call on Review).
 * All return the ids of the people they notified; the caller publishes
 * `notification.changed` for them after its commit
 * (`publishNotificationsChanged`, or `publishAppliedChange` for
 * `AppliedLeadChange.notified`), and their streams recount the bell.
 *
 * Reading (rules 2, 3 and 5): always the signed-in person's own rows
 * (`user_id = viewer`), admins included. Marking read checks the row is
 * theirs, and tells their other screens.
 *
 * In-app only (rule 4): nothing here sends anything anywhere.
 */

type Reader = Database | Tx;

/** Who made the change a notification is about: a person, or an integration by name. */
export interface NotificationActor {
  actorId: string | null;
  actorLabel: string | null;
}

/** A person did it. */
export function personActor(userId: string | null): NotificationActor {
  return { actorId: userId, actorLabel: null };
}

/** An integration did it ("JustCall", "Instantly", "CRM (automatic)", "N8N (workflow)"). */
export function labelActor(label: string): NotificationActor {
  return { actorId: null, actorLabel: label };
}

/** Rows per insert or lookup, well under Postgres's parameter limit. */
const CHUNK = 500;

function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** A lead given to `repId` (who had `previousRepId`, or nobody). */
export interface LeadAssignment {
  leadId: string;
  repId: string | null;
  previousRepId?: string | null;
}

/**
 * Rule 1(a): "a lead is assigned to them by someone else". One notification
 * per lead that now has a rep it didn't have before, given by a person who
 * isn't that rep. `assignedById` null (an integration) notifies nobody, as
 * does a person assigning a lead to themselves. A call claiming a lead for
 * the rep who made it never gets here (`applyLeadChangeInTx` skips it, even
 * when an admin attaches the call from Review). Returns who was notified.
 */
export async function notifyLeadsAssignedInTx(
  tx: Tx,
  assignments: LeadAssignment[],
  assignedById: string | null,
): Promise<string[]> {
  if (!assignedById) return [];
  const values = assignments
    .filter((a) => a.repId && a.repId !== (a.previousRepId ?? null) && a.repId !== assignedById)
    .map((a) => ({ userId: a.repId!, kind: "lead_assigned" as const, leadId: a.leadId, actorId: assignedById }));
  for (const part of chunks(values)) await tx.insert(notifications).values(part);
  return [...new Set(values.map((v) => v.userId))];
}

/**
 * Rule 1(b): Review items were just added (`items`, with their leads). Each
 * item on a lead that has a rep and isn't in Trash notifies that rep, once
 * per item. Items without a lead, or on an unassigned lead, notify nobody.
 * Returns who was notified.
 */
export async function notifyReviewItemsInTx(
  tx: Tx,
  items: { id: string; leadId: string | null }[],
  actor: NotificationActor,
): Promise<string[]> {
  const onLeads = items.filter((i): i is { id: string; leadId: string } => Boolean(i.leadId));
  if (!onLeads.length) return [];
  const repByLead = new Map<string, string>();
  for (const part of chunks([...new Set(onLeads.map((i) => i.leadId))])) {
    const rows = await tx
      .select({ id: leads.id, repId: leads.assignedRepId })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(inArray(leads.id, part), isNotNull(leads.assignedRepId), isNull(leads.deletedAt), isNull(organizations.deletedAt)));
    for (const r of rows) if (r.repId) repByLead.set(r.id, r.repId);
  }
  const values = onLeads.flatMap((i) => {
    const repId = repByLead.get(i.leadId);
    return repId
      ? [{ userId: repId, kind: "review_item" as const, leadId: i.leadId, reviewItemId: i.id, actorId: actor.actorId, actorLabel: actor.actorLabel }]
      : [];
  });
  for (const part of chunks(values)) await tx.insert(notifications).values(part);
  return [...new Set(values.map((v) => v.userId))];
}

/**
 * Rule 1(b), second half (user decision 2026-12-24, rule 8): "a JustCall call
 * they made or took can't be matched to any lead". The call's Review item
 * (`unmatched_call`, or `multi_match_call` when several leads have the
 * number) has no lead, so it notifies the call's agent: `agentUserId`, the
 * CRM user whose email is the JustCall agent's, who sorts it out on Review
 * with the admins (src/server/review.ts). An agent who isn't a CRM user
 * (null) means nobody is notified. The notification has no lead; it opens the
 * Review page for the call. Returns who was notified.
 */
export async function notifyUnmatchedCallInTx(
  tx: Tx,
  item: { id: string; agentUserId: string | null },
  actor: NotificationActor,
): Promise<string[]> {
  if (!item.agentUserId) return [];
  await tx.insert(notifications).values({
    userId: item.agentUserId,
    kind: "review_item",
    leadId: null,
    reviewItemId: item.id,
    actorId: actor.actorId,
    actorLabel: actor.actorLabel,
  });
  return [item.agentUserId];
}

/**
 * Unit 5.4 (docs/done/email-replies.md rule 4): an email from the lead
 * arrived in the shared mailbox. The lead's rep gets "<name> replied", opening
 * the lead; a lead with no rep (or in Trash) notifies nobody. `sender` is the
 * sender's name or address, kept as the notification's `actorLabel`.
 * Returns who was notified.
 */
export async function notifyEmailReplyInTx(tx: Tx, input: { leadId: string; sender: string }): Promise<string[]> {
  const [lead] = await tx
    .select({ repId: leads.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, input.leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!lead?.repId) return [];
  await tx.insert(notifications).values({
    userId: lead.repId,
    kind: "email_reply",
    leadId: input.leadId,
    actorId: null,
    actorLabel: input.sender.slice(0, 200),
  });
  return [lead.repId];
}

/**
 * Inserts Review items and notifies the reps of their leads (rule 1(b)):
 * the one way the server adds a Review item on a lead, so none is missed.
 * Returns the new items' ids (in the order given) and who was notified.
 */
export async function insertReviewItemsInTx(
  tx: Tx,
  values: (typeof reviewItems.$inferInsert)[],
  actor: NotificationActor,
): Promise<{ ids: string[]; notified: string[] }> {
  if (!values.length) return { ids: [], notified: [] };
  const rows: { id: string; leadId: string | null }[] = [];
  for (const part of chunks(values)) {
    rows.push(...(await tx.insert(reviewItems).values(part).returning({ id: reviewItems.id, leadId: reviewItems.leadId })));
  }
  const notified = await notifyReviewItemsInTx(tx, rows, actor);
  return { ids: rows.map((r) => r.id), notified };
}

// --- Reading ---------------------------------------------------------------------------

const actors = alias(users, "notification_actors");

/** The Review items of a call with no single lead (as `CALL_REVIEW_REASONS` in call-review.ts, which imports this module's callers). */
const CALL_ITEM_REASONS = ["unmatched_call", "multi_match_call"] as const satisfies readonly ReviewReason[];

/**
 * The bell's notifications for one person (rules 2 and 5): their own rows
 * only (`user_id = viewer`, admins too), newest first, at most
 * `NOTIFICATION_ROW_LIMIT`, and the exact number unread. Each row says what
 * happened, who did it and whether the person may still open the lead (not
 * in Trash, and theirs to see); one they can't open is still listed, and says
 * why. A call's notification has no lead (rule 8): it names the call and
 * links to its Review item, and is kept only while that item exists. No
 * session here (the live stream calls it for the person it serves).
 */
export async function loadLeadNotifications(reader: Reader, viewer: Viewer): Promise<LeadNotifications> {
  const rows = await reader
    .select({
      id: notifications.id,
      kind: notifications.kind,
      createdAt: notifications.createdAt,
      readAt: notifications.readAt,
      leadId: notifications.leadId,
      leadName: organizations.name,
      leadRepId: leads.assignedRepId,
      leadDeletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      actorName: actors.name,
      actorEmail: actors.email,
      actorLabel: notifications.actorLabel,
      reviewItemId: reviewItems.id,
      reviewReason: reviewItems.reason,
      reviewDetails: reviewItems.details,
      unread: sql<number>`count(*) filter (where ${notifications.readAt} is null) over ()`.mapWith(Number),
    })
    .from(notifications)
    .leftJoin(leads, eq(notifications.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(actors, eq(notifications.actorId, actors.id))
    .leftJoin(reviewItems, eq(notifications.reviewItemId, reviewItems.id))
    .where(
      and(
        eq(notifications.userId, viewer.id),
        // 3.2b adds lead_overdue to the screen with its wording; 5.4 added email_reply.
        inArray(notifications.kind, ["lead_assigned", "review_item", "email_reply"]),
        // About a lead, or (rule 8) a call that matched no single lead, whose Review item it opens.
        or(isNotNull(leads.id), and(isNull(notifications.leadId), inArray(reviewItems.reason, [...CALL_ITEM_REASONS]))),
      ),
    )
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(NOTIFICATION_ROW_LIMIT);

  const items: LeadNotification[] = rows.map((r) => {
    const base = {
      kind: r.kind as LeadNotification["kind"],
      id: r.id,
      at: r.createdAt.toISOString(),
      read: r.readAt !== null,
      actorName: r.actorEmail ? displayName({ name: r.actorName, email: r.actorEmail }) : (r.actorLabel ?? null),
      reviewReason: (r.reviewReason as ReviewReason | null) ?? null,
    };
    if (!r.leadId) {
      // A call with no lead: it opens Review, where its agent (this person) and admins sort it out.
      const details = r.reviewDetails ?? {};
      return {
        ...base,
        leadId: null,
        leadName: null,
        call: {
          label: callNotificationLabel(details.direction, details.phone),
          reviewHref: reviewItemHref(r.reviewReason as ReviewReason, r.reviewItemId!),
        },
        canOpen: true,
        blocked: null,
      };
    }
    const inTrash = Boolean(r.leadDeletedAt || r.orgDeletedAt);
    const sees = canViewLead(viewer, r.leadRepId ?? null);
    return {
      ...base,
      leadId: r.leadId,
      leadName: r.leadName,
      call: null,
      canOpen: !inTrash && sees,
      blocked: inTrash ? "trash" : sees ? null : "another_rep",
    };
  });
  return { unread: rows[0]?.unread ?? 0, items };
}

// --- Read state (rule 3) ---------------------------------------------------------------

const NOT_YOURS = "That notification no longer exists or isn't yours.";

/**
 * The person opened one notification: it is read, for them only. Refused
 * (`NotFoundError`) for an id that isn't one of their own, whoever asks,
 * admins included (rule 5). Already read: nothing changes. Their other
 * screens are told (`notification.changed`), so every badge drops together.
 */
export async function markNotificationRead(notificationId: unknown): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  if (typeof notificationId !== "string" || !isUuid(notificationId)) throw new NotFoundError(NOT_YOURS);
  const mine = and(eq(notifications.id, notificationId), eq(notifications.userId, user.id));
  const updated = await db
    .update(notifications)
    .set({ readAt: new Date(), updatedAt: new Date() })
    .where(and(mine, isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  if (updated.length) {
    publishNotificationsChanged([user.id]);
    return;
  }
  const [exists] = await db.select({ id: notifications.id }).from(notifications).where(mine).limit(1);
  if (!exists) throw new NotFoundError(NOT_YOURS);
}

/** "Mark all read": every unread notification of the signed-in person's own. Returns how many. */
export async function markAllNotificationsRead(): Promise<number> {
  const user = await requireUser();
  const db = await getDb();
  const updated = await db
    .update(notifications)
    .set({ readAt: new Date(), updatedAt: new Date() })
    .where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  if (updated.length) publishNotificationsChanged([user.id]);
  return updated.length;
}
