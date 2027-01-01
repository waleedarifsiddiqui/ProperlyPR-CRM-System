import { and, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { goalSettings, leadComments, leadOverdueNotices, leads, notifications, organizations, reviewItems, tasks, users } from "@/db/schema";
import { commentHref } from "@/lib/comments";
import type { ReviewReason } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import { RULES_NOTIFICATION_LABEL } from "@/lib/lead-rotation";
import {
  callNotificationLabel,
  NOTIFICATION_ROW_LIMIT,
  reviewItemHref,
  todayForRepHref,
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
 * - Unit 3.2b, from the scheduled jobs (src/server/notification-jobs.ts):
 *   `notifyLeadsOverdueInTx` (rule 1(c), once per lead via
 *   `lead_overdue_notices`), `notifyStepsDueInTx` (rule 9(a), once per step
 *   via `tasks.due_notified_at`), `notifyOverdueDigestInTx` (rule 9(b), once
 *   per admin, rep and day) and `deleteOldReadNotifications` (rule 5).
 * - Unit 4.5b (done rule reporting.md 16): `notifyCelebrationInTx`, from
 *   `applyLeadChangeInTx`, when a person moves a lead to Meeting booked or Won.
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
 * Unit 3.3 (done rule lead-assignment.md 3): the lead assignment rules gave
 * these leads a rep. Each new rep gets the same `lead_assigned` notification
 * as a hand assignment, by "the assignment rules" (`actorLabel`, no
 * `actorId`), except the person whose own action triggered the rules
 * (`triggeredById`: they added or imported the lead, or pressed the button).
 * Returns who was notified.
 */
export async function notifyLeadsAssignedByRulesInTx(
  tx: Tx,
  assignments: LeadAssignment[],
  triggeredById: string | null,
): Promise<string[]> {
  const values = assignments
    .filter((a) => a.repId && a.repId !== (a.previousRepId ?? null) && a.repId !== triggeredById)
    .map((a) => ({
      userId: a.repId!,
      kind: "lead_assigned" as const,
      leadId: a.leadId,
      actorId: null,
      actorLabel: RULES_NOTIFICATION_LABEL,
    }));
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
 * Unit 5.5a (done rule cadences.md 2): `followUpPaused` when the reply paused
 * the lead's follow-up; the same one bell then says "<name> replied,
 * follow-up paused" (`details.followUpPaused`). Also written for Instantly's
 * `reply_received` when it paused a follow-up (src/server/instantly.ts).
 * Returns who was notified.
 */
export async function notifyEmailReplyInTx(
  tx: Tx,
  input: { leadId: string; sender: string; followUpPaused?: boolean },
): Promise<string[]> {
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
    ...(input.followUpPaused ? { details: { followUpPaused: true } } : {}),
  });
  return [lead.repId];
}

/**
 * Unit 4.5b (done rule reporting.md 16): "a bell notification to the whole
 * team when a lead is moved to Meeting booked or Won, naming the rep (admins
 * can turn it off on Settings)". Called by `applyLeadChangeInTx` in the same
 * transaction as the status change, after its timeline row, only for a
 * person's logged move to a new celebrated status (`isCelebratedMove`; never
 * an import, an integration, the follow-up engine or Undo). Every approved
 * user except the person who made the change gets one `celebration` row
 * (`actorId` the rep, `actorLabel` their name then, `details.celebrated` the
 * status), opening the lead. Nobody is told when celebrations are off
 * (`goal_settings.celebrations_enabled`), or when the lead or its
 * organization is in Trash. Returns who was notified.
 */
export async function notifyCelebrationInTx(tx: Tx, input: { leadId: string; actorId: string; celebrated: string }): Promise<string[]> {
  const [settings] = await tx
    .select({ on: goalSettings.celebrationsEnabled })
    .from(goalSettings)
    .where(eq(goalSettings.id, "default"))
    .limit(1);
  if (settings && !settings.on) return [];
  const [lead] = await tx
    .select({ id: leads.id })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, input.leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!lead) return [];
  const [actor] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, input.actorId)).limit(1);
  const team = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.status, "approved"), sql`${users.id} <> ${input.actorId}`));
  const values = team.map((u) => ({
    userId: u.id,
    kind: "celebration" as const,
    leadId: input.leadId,
    actorId: input.actorId,
    actorLabel: actor ? (displayName(actor) ?? null) : null,
    details: { celebrated: input.celebrated },
  }));
  for (const part of chunks(values)) await tx.insert(notifications).values(part);
  return values.map((v) => v.userId);
}

// --- Unit 3.2b: the time-based notifications (written by src/server/notification-jobs.ts) ---

/** A lead past its due date, and who it belongs to now. */
export interface OverdueLead {
  leadId: string;
  repId: string | null;
  dueDate: string;
}

/**
 * Rule 1(c) and rule 7 ("once per lead", full stop): each lead is handled
 * once, ever. Its `lead_overdue_notices` row is inserted first (ON CONFLICT
 * DO NOTHING), and only a lead whose row this call inserted notifies its rep
 * ("Past its due date", opening the lead). So two runs at once, a run
 * repeated after a crash, or a due date moved and missed again never notify
 * twice; and the mark outlives the notification, which the 30-day cleanup
 * deletes once read. A lead with no rep is marked with nobody told. Returns
 * who was notified.
 */
export async function notifyLeadsOverdueInTx(tx: Tx, items: OverdueLead[]): Promise<string[]> {
  const notified: string[] = [];
  for (const part of chunks(items)) {
    const marked = await tx
      .insert(leadOverdueNotices)
      .values(part.map((i) => ({ leadId: i.leadId, dueDate: i.dueDate, userId: i.repId })))
      .onConflictDoNothing({ target: leadOverdueNotices.leadId })
      .returning({ leadId: leadOverdueNotices.leadId, userId: leadOverdueNotices.userId, dueDate: leadOverdueNotices.dueDate });
    const values = marked.flatMap((m) =>
      m.userId
        ? [{ userId: m.userId, kind: "lead_overdue" as const, leadId: m.leadId, actorLabel: null, details: { dueDate: m.dueDate } }]
        : [],
    );
    if (values.length) await tx.insert(notifications).values(values).onConflictDoNothing();
    notified.push(...values.map((v) => v.userId));
  }
  return [...new Set(notified)];
}

/** A follow-up step that has reached its due time, with its name ("Day 3 call, new time of day"). */
export interface DueStep {
  taskId: string;
  stepName: string;
}

/**
 * Rule 9(a): each step is announced once. The step is claimed with one
 * conditional UPDATE (`due_notified_at` still null, still open, still due by
 * `now`), so only the
 * run that set it notifies; its owner then (read back from the same UPDATE)
 * gets "Follow-up due: <step>", opening the lead. A step whose owner account
 * is gone (null) is marked with nobody told. Returns who was notified and
 * how many steps were announced.
 */
export async function notifyStepsDueInTx(tx: Tx, steps: DueStep[], now: Date): Promise<{ notified: string[]; announced: number }> {
  const names = new Map(steps.map((s) => [s.taskId, s.stepName]));
  const notified: string[] = [];
  let announced = 0;
  for (const part of chunks(steps)) {
    const claimed = await tx
      .update(tasks)
      .set({ dueNotifiedAt: now })
      // Re-checked here, under the row lock: still open, not announced, and still due (not moved later meanwhile).
      .where(
        and(
          inArray(tasks.id, part.map((s) => s.taskId)),
          isNull(tasks.dueNotifiedAt),
          eq(tasks.status, "open"),
          lte(tasks.dueAt, now),
          // Unit 5.5a: not paused by a reply since the job read it.
          isNull(tasks.pausedAt),
        ),
      )
      .returning({ id: tasks.id, ownerId: tasks.ownerId, leadId: tasks.leadId });
    const values = claimed.flatMap((c) =>
      c.ownerId
        ? [
            {
              userId: c.ownerId,
              kind: "step_due" as const,
              leadId: c.leadId,
              taskId: c.id,
              details: { stepName: (names.get(c.id) ?? "").slice(0, 200) },
            },
          ]
        : [],
    );
    if (values.length) await tx.insert(notifications).values(values);
    announced += values.length;
    notified.push(...values.map((v) => v.userId));
  }
  return { notified: [...new Set(notified)], announced };
}

/** One digest line: an admin told how many overdue follow-up steps a rep has. */
export interface DigestLine {
  adminId: string;
  repId: string;
  count: number;
  /** The Eastern day the digest is for (YYYY-MM-DD). */
  day: string;
}

/**
 * Rule 9(b): one notification per admin, rep and day ("Ali has 7 overdue
 * follow-ups", opening Today filtered to Ali). The unique index on (admin,
 * rep, day) makes a repeat insert do nothing. Returns the admins notified and
 * how many lines were written.
 */
export async function notifyOverdueDigestInTx(tx: Tx, lines: DigestLine[]): Promise<{ notified: string[]; written: number }> {
  const notified: string[] = [];
  for (const part of chunks(lines)) {
    const rows = await tx
      .insert(notifications)
      .values(
        part.map((l) => ({
          userId: l.adminId,
          kind: "overdue_digest" as const,
          subjectUserId: l.repId,
          forDay: l.day,
          details: { count: l.count },
        })),
      )
      .onConflictDoNothing()
      .returning({ userId: notifications.userId });
    notified.push(...rows.map((r) => r.userId));
  }
  return { notified: [...new Set(notified)], written: notified.length };
}

/** Rule 5: read notifications are kept this long, then deleted; unread ones are kept. */
export const READ_NOTIFICATION_DAYS = 30;

/**
 * Rule 5's retention: deletes every read notification made more than 30 days
 * before `now`; unread ones stay however old. Returns how many went and whose
 * they were (so their open bells recount).
 */
export async function deleteOldReadNotifications(db: Database, now: Date): Promise<{ deleted: number; userIds: string[] }> {
  const cutoff = new Date(now.getTime() - READ_NOTIFICATION_DAYS * 86_400_000);
  const rows = await db
    .delete(notifications)
    .where(and(isNotNull(notifications.readAt), lt(notifications.createdAt, cutoff)))
    .returning({ userId: notifications.userId });
  return { deleted: rows.length, userIds: [...new Set(rows.map((r) => r.userId))] };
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
/** Unit 3.2b: the rep an admin's digest line is about. */
const subjects = alias(users, "notification_subjects");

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
      // Unit 3.2b: what a time-based one says, and the rep a digest line is about.
      details: notifications.details,
      subjectId: subjects.id,
      subjectName: subjects.name,
      subjectEmail: subjects.email,
      // Unit 3.5: a mention's comment, the lead's organization (where it opens), and whether a live comment
      // on the lead still mentions this person (rule 4's read-only access).
      commentId: notifications.commentId,
      organizationId: leads.organizationId,
      mentioned: sql<boolean>`exists (select 1 from ${leadComments} where ${leadComments.leadId} = ${notifications.leadId} and ${leadComments.deletedAt} is null and ${leadComments.mentions} @> array[${viewer.id}]::uuid[])`,
      unread: sql<number>`count(*) filter (where ${notifications.readAt} is null) over ()`.mapWith(Number),
    })
    .from(notifications)
    .leftJoin(leads, eq(notifications.leadId, leads.id))
    .leftJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(actors, eq(notifications.actorId, actors.id))
    .leftJoin(reviewItems, eq(notifications.reviewItemId, reviewItems.id))
    .leftJoin(subjects, eq(notifications.subjectUserId, subjects.id))
    .where(
      and(
        eq(notifications.userId, viewer.id),
        // 5.4 added email_reply; 3.2b lead_overdue, step_due and overdue_digest; 3.5 mention; 4.5b celebration; 6.1 workflow_rule.
        inArray(notifications.kind, [
          "lead_assigned",
          "review_item",
          "email_reply",
          "lead_overdue",
          "step_due",
          "overdue_digest",
          "mention",
          "celebration",
          "workflow_rule",
        ]),
        or(
          // About a lead,
          isNotNull(leads.id),
          // or (rule 8) a call that matched no single lead, whose Review item it opens,
          and(isNull(notifications.leadId), inArray(reviewItems.reason, [...CALL_ITEM_REASONS])),
          // or (3.2b, rule 9(b)) an admin's digest line about a rep, which opens Today filtered to them.
          and(eq(notifications.kind, "overdue_digest"), isNotNull(subjects.id)),
        ),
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
      dueDate: r.details?.dueDate ?? null,
      stepName: r.details?.stepName ?? null,
      // Unit 5.5a: the reply paused the lead's follow-up ("Jane Doe replied, follow-up paused").
      followUpPaused: r.details?.followUpPaused === true,
      digest: null,
      celebrated: r.details?.celebrated ?? null,
      ...(r.kind === "workflow_rule" ? { ruleName: r.details?.ruleName ?? null, ruleMessage: r.details?.message ?? null } : {}),
    };
    if (r.kind === "overdue_digest" && r.subjectId && r.subjectEmail) {
      // Unit 3.2b: no lead; it opens Today filtered to the rep (their own tasks when it is the admin's own steps).
      const you = r.subjectId === viewer.id;
      return {
        ...base,
        leadId: null,
        leadName: null,
        call: null,
        canOpen: true,
        blocked: null,
        digest: {
          repName: displayName({ name: r.subjectName, email: r.subjectEmail }) ?? r.subjectEmail,
          count: r.details?.count ?? 0,
          you,
          href: todayForRepHref(r.subjectId, you),
        },
      };
    }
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
    if (r.kind === "mention") {
      // Unit 3.5 (comments.md rules 3 and 4): "<author> mentioned you on <organization>", opening the record
      // scrolled to the comment, for as long as the person may see the lead, normally or through a mention.
      const open = !inTrash && (sees || Boolean(r.mentioned));
      return {
        ...base,
        leadId: r.leadId,
        leadName: r.leadName,
        call: null,
        canOpen: open,
        blocked: open ? null : inTrash ? "trash" : "comment_removed",
        href: open && r.organizationId && r.commentId ? commentHref(r.organizationId, r.commentId) : null,
      };
    }
    // Unit 4.5b: a celebration about a teammate's lead says so, rather than "now another rep's".
    const notMine = r.kind === "celebration" ? "teammate" : "another_rep";
    return {
      ...base,
      leadId: r.leadId,
      leadName: r.leadName,
      call: null,
      canOpen: !inTrash && sees,
      blocked: inTrash ? "trash" : sees ? null : notMine,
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
