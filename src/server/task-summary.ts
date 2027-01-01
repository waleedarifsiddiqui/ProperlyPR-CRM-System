import { isInviteStep } from "@/lib/follow-up";
import { now as clockNow } from "@/lib/clock";
import { and, asc, eq, inArray, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leadTracks, leads, organizations, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { outreachBlock } from "@/lib/outreach";
import {
  NOTIFICATION_ITEM_LIMIT,
  TODAY_DUE_TASK_LIMIT,
  TODAY_TASK_LIMIT,
  type NotificationItem,
  type NotificationSummary,
  type TodayTask,
  type TodayTasks,
} from "@/lib/task-summary";
import { RESTING_STATUSES } from "@/lib/statuses";
import { easternDate, nextEasternMidnight } from "@/lib/time";
import { requireUser } from "@/server/auth";
import { InvalidInputError } from "./errors";
import { publishTasksSeen } from "./events";
import { taskNotStopped } from "./contact-stop";
import { canEditLead, canViewLead, type Viewer } from "./lead-access";
import { displayName, summaryColumns } from "./lead-summary";
import type { Tx } from "./leads";
import { loadLeadNotifications } from "./notifications";
import { aiDraftReadySql } from "./ai-draft-ready";
import { completers, creators, owners, taskColumns, taskStepInfo, toView } from "./tasks";

/**
 * The viewer's open tasks on Today and the notification bell (unit 3.1b;
 * done rules `docs/done/tasks.md` 2 and 5, docs/architecture.md "Today and
 * the bell (unit 3.1b)").
 *
 * The bell (`loadNotificationSummary`): one query on the viewer's open tasks
 * (the `(owner_id, status, due_at)` index) returns the panel's rows and, with
 * window counts, the exact numbers: overdue, due later today (US Eastern day)
 * and new (given to them by someone else after `users.tasks_seen_at`). The
 * live stream (src/app/api/events/route.ts) sends it when it opens and after
 * every change to the viewer's tasks; `GET /api/tasks/summary` answers the
 * browser's own recount at Eastern midnight.
 *
 * Only the owner's tasks count: a rep's bell is their own work, and an
 * admin's bell is theirs too (everyone's tasks are on Today, for admins).
 *
 * Unit 3.2a: the summary also carries the person's own notifications
 * (`notifications`, src/server/notifications.ts); the badge is their unread
 * count plus the task count (`badgeCount`, done rule notifications.md 2).
 */

type Reader = Database | Tx;

const assigners = alias(users, "task_assigners");

/** When the task was given to its current owner (tasks from before migration 0023: when it was made). */
const assignedAtSql = sql<string>`coalesce(${tasks.assignedAt}, ${tasks.createdAt})`;
/** Who gave it to them (before 0023: whoever made it). */
const assignedBySql = sql`(case when ${tasks.assignedAt} is null then ${tasks.createdById} else ${tasks.assignedById} end)`;

function seenAtSql(viewerId: string) {
  return sql`(select ${users.tasksSeenAt} from ${users} where ${users.id} = ${viewerId})`;
}

/**
 * New on the bell: given by someone else (or by an account since removed) after the owner last looked.
 * Unit 3.7a-1: a follow-up step the CRM set for the lead's rep (no assigner) isn't "given" to anyone; it
 * shows when it is due, like their own tasks. One an admin passes on (or a reassignment of the lead
 * brings them) is new as usual. Unit 3.27: the same for a default next step the CRM set (`defaultStep`).
 */
function isNewSql(viewerId: string) {
  return sql`(((${tasks.trackId} is null and ${tasks.defaultStep} is null) or ${tasks.assignedById} is not null) and ${assignedBySql} is distinct from ${tasks.ownerId} and ${assignedAtSql} > coalesce(${seenAtSql(viewerId)}, '-infinity'::timestamptz))`;
}

/**
 * Unit 3.7a-1 (done rule follow-up.md 3): a lead in Closed for now is hidden from Today and the bell, so its
 * tasks are left out of both until a new call or outcome reopens it. Unit 4.1b: a Won lead too (a won deal
 * needs no next step); see `RESTING_STATUSES`.
 */
const notResting = notInArray(leads.status, [...RESTING_STATUSES]);

const iso = (value: Date | string) => new Date(value).toISOString();

/**
 * The bell for one person, as of `now`. Rows: their open tasks that are
 * overdue, due today (US Eastern) or new, new ones first, then soonest due, at
 * most `NOTIFICATION_ITEM_LIMIT`; the counts are exact whatever the limit.
 * No session here (the live stream calls it for the person it serves); the
 * caller passes the signed-in viewer.
 */
export async function loadNotificationSummary(reader: Reader, viewer: Viewer, now: Date = clockNow()): Promise<NotificationSummary> {
  const endOfToday = nextEasternMidnight(now);
  // Unit 5.5a (cadences.md 2): a step paused after a reply is listed ("Paused: <name> replied") but isn't due,
  // overdue or new, so no count (and so not the badge) includes it.
  const paused = sql`(${tasks.pausedAt} is not null)`;
  const isNew = sql`(${isNewSql(viewer.id)} and not ${paused})`;
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const rows = await reader
    .select({
      id: tasks.id,
      title: tasks.title,
      dueAt: tasks.dueAt,
      leadId: tasks.leadId,
      leadName: organizations.name,
      leadRepId: leads.assignedRepId,
      leadDeletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      isNew: sql<boolean>`${isNew}`.mapWith(Boolean),
      assignedAt: assignedAtSql,
      fromName: assigners.name,
      fromEmail: assigners.email,
      // Unit 3.7a-2: a follow-up step's track (its name and template) and whether its lead may be emailed now.
      trackId: tasks.trackId,
      // Unit 3.27: the lead's default next step (a call) acts like a call step on the bell.
      defaultStep: tasks.defaultStep,
      trackStep: tasks.trackStep,
      trackKind: leadTracks.kind,
      trackVariant: leadTracks.variant,
      personName: leads.personName,
      workingEmail: leads.workingEmail,
      // Run 3 (sales-small-fixes.md 2, R05): "Confirm this address" in place of the Email button.
      publishedEmailCandidate: leads.publishedEmailCandidate,
      // Run 3 (R04): the invite step's Prepare invite needs the agreed meeting time.
      agreedTime: leads.agreedTime,
      emailAllowed: leads.emailAllowed,
      doNotEmail: leads.doNotEmail,
      doNotCall: leads.doNotCall,
      dncPhoneReviewOpen: summaryColumns.dncPhoneReviewOpen,
      // Unit 3.26: the row's Call, "No answer" and the AI draft chip (done rules sales-small-fixes.md 1, 4 and 6).
      leadStatus: leads.status,
      phone: leads.phone,
      aiDraftReady: aiDraftReadySql(),
      overdue: sql<number>`count(*) filter (where not ${isNew} and not ${paused} and ${tasks.dueAt} < ${nowSql}) over ()`.mapWith(Number),
      dueToday: sql<number>`count(*) filter (where not ${isNew} and not ${paused} and ${tasks.dueAt} >= ${nowSql}) over ()`.mapWith(Number),
      assigned: sql<number>`count(*) filter (where ${isNew}) over ()`.mapWith(Number),
      total: sql<number>`count(*) filter (where not ${paused}) over ()`.mapWith(Number),
      pausedBy: sql<string | null>`case when ${paused} then coalesce(${leadTracks.pausedBy}, 'Someone') end`,
    })
    .from(tasks)
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(assigners, sql`${assigners.id} = ${assignedBySql}`)
    .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
    .where(
      and(
        eq(tasks.ownerId, viewer.id),
        eq(tasks.status, "open"),
        notResting,
        // R06: the bell counts no call or email work on a stopped contact (its custom tasks stay).
        taskNotStopped(),
        or(lt(tasks.dueAt, endOfToday), sql`${isNew}`, sql`${paused}`),
      ),
    )
    .orderBy(sql`${isNew} desc`, asc(tasks.dueAt), asc(tasks.createdAt), asc(tasks.id))
    .limit(NOTIFICATION_ITEM_LIMIT);

  // Unit 3.2a: the person's own notifications travel with the same summary (one more indexed query).
  const leadNotifications = await loadLeadNotifications(reader, viewer);

  const first = rows[0];
  const items: NotificationItem[] = rows.map((r) => {
    const canOpen = !r.leadDeletedAt && !r.orgDeletedAt && canViewLead(viewer, r.leadRepId);
    const step = taskStepInfo({ trackId: r.trackId, trackStep: r.trackStep }, r.trackKind, r.trackVariant);
    // "Write email" (unit 3.26; was "Email from template") on the bell's row: an email step on a lead this person may email now
    // (the Email button's own rule, so the row never offers what the record wouldn't; the server checks again).
    // Run 3 (sales-small-fixes.md 2): a lead with no working email still gets the row's button, which is
    // then "Add email" (or "Confirm this address"), as everywhere the Email button would be.
    const emailable =
      canOpen && canEditLead(viewer, r.leadRepId) && !r.doNotCall && !r.dncPhoneReviewOpen && !r.doNotEmail && r.emailAllowed !== "no";
    // Unit 3.26: the person may log an outcome on (and call) the lead from the row, as from Today's.
    const canEdit = canOpen && canEditLead(viewer, r.leadRepId);
    return {
      kind: "task",
      id: r.id,
      title: r.title,
      at: r.dueAt.toISOString(),
      leadId: r.leadId,
      leadName: r.leadName,
      canOpen,
      isNew: r.isNew,
      fromName: r.fromEmail ? displayName({ name: r.fromName, email: r.fromEmail }) : null,
      assignedAt: iso(r.assignedAt),
      followUp: r.trackId !== null,
      pausedBy: r.pausedBy,
      emailStep:
        step?.templateKey && emailable
          ? {
              toName: r.personName?.trim() || null,
              toEmail: r.workingEmail?.trim() ?? "",
              aiDraftReady: Boolean(r.aiDraftReady),
              publishedEmailCandidate: r.publishedEmailCandidate?.trim() || null,
              // Run 3 (R04, R05): the meeting's invite step is done by the calendar invite (Prepare invite).
              ...(isInviteStep(r.trackKind, r.trackStep) ? { invite: true, meetingAt: r.agreedTime?.toISOString() ?? null } : {}),
            }
          : null,
      callStep: step?.action === "call" || r.defaultStep !== null,
      // Run 3 (R05): the server refuses Complete on these (assertNotSendStep in tasks.ts), so the row offers none.
      sendStep: step?.action === "email" || isInviteStep(r.trackKind, r.trackStep),
      canEdit,
      leadStatus: canEdit ? r.leadStatus : null,
      phone: canEdit ? r.phone : null,
      outreachBlock: canEdit ? outreachBlock({ doNotCall: Boolean(r.doNotCall), dncPhoneReviewOpen: Boolean(r.dncPhoneReviewOpen) }) : null,
    };
  });
  return {
    at: now.toISOString(),
    day: easternDate(now),
    counts: {
      overdue: first?.overdue ?? 0,
      dueToday: first?.dueToday ?? 0,
      assigned: first?.assigned ?? 0,
      total: first?.total ?? 0,
    },
    items,
    notifications: leadNotifications,
  };
}

/** The bell for the signed-in person (GET /api/tasks/summary). */
export async function getNotificationSummary(): Promise<NotificationSummary> {
  const user = await requireUser();
  return loadNotificationSummary(await getDb(), user);
}

/**
 * The bell's panel was opened and showed these new tasks: the person has now
 * seen everything given to them up to the newest of them. `tasks_seen_at`
 * moves to that task's assignment time (never back), so a task given to them
 * a moment after the panel was drawn still counts as new. Only the person's
 * own open tasks count. Their other screens (a phone and a desktop) are told
 * (`tasks.seen`), so every badge drops together. Returns the new summary.
 */
export async function markTasksSeen(taskIds: unknown): Promise<NotificationSummary> {
  const user = await requireUser();
  const db = await getDb();
  if (!Array.isArray(taskIds) || taskIds.length > NOTIFICATION_ITEM_LIMIT || !taskIds.every(isUuid)) {
    throw new InvalidInputError("Those notifications couldn't be marked as seen.");
  }
  const ids = [...new Set(taskIds as string[])];
  if (ids.length) {
    const newest = sql`(select max(${assignedAtSql}) from ${tasks} where ${and(inArray(tasks.id, ids), eq(tasks.ownerId, user.id))})`;
    // greatest() skips nulls: nothing matched leaves the mark as it was.
    const [row] = await db
      .update(users)
      .set({ tasksSeenAt: sql`greatest(${users.tasksSeenAt}, ${newest})` })
      .where(eq(users.id, user.id))
      .returning({ id: users.id });
    if (row) publishTasksSeen({ userId: user.id });
  }
  return loadNotificationSummary(db, user);
}

/**
 * Today's Tasks section (rule 2): the viewer's open tasks, or, for an admin
 * who asked (`everyone`), every open task, as for leads (admins see all).
 * Tasks on leads in Trash are included and marked (rule 4: shown, no call or
 * email). A task's owner sees their task on a lead since given to another
 * rep (they may still complete it, 3.1a), without a link to the lead.
 *
 * Unit 3.2b (done rule notifications.md 9(b)): an admin's everyone view can
 * be filtered to one person (`owner`, a user id; the admin digest opens it).
 * Ignored for reps, and for an id that isn't a user.
 *
 * Phase 8 (rep-workflow-fixes.md 1, "Explain each count through its rows,
 * including any work outside the visible page"): every task due by the end of
 * the Eastern day (so every overdue one, and every one that can turn overdue
 * today without a reload) is loaded, up to `TODAY_DUE_TASK_LIMIT`; only the
 * later ones stop at `TODAY_TASK_LIMIT`. So the overdue count and its rows are
 * never cut short by the page's limit.
 */
export async function getTodayTasks({
  everyone = false,
  owner = null,
  now = clockNow(),
}: { everyone?: boolean; owner?: unknown; now?: Date } = {}): Promise<TodayTasks> {
  const user = await requireUser();
  return loadTodayTasks(await getDb(), user, { everyone, owner, now });
}

/**
 * `getTodayTasks` for a person already signed in. `limit`, `dueLimit`: tests only. `overdueOnly` (the sidebar's
 * Today badge, which only counts): just the tasks already past their due time and not paused, nothing later.
 */
export async function loadTodayTasks(
  db: Database,
  user: Viewer,
  {
    everyone = false,
    owner = null,
    now = clockNow(),
    limit = TODAY_TASK_LIMIT,
    dueLimit = TODAY_DUE_TASK_LIMIT,
    overdueOnly = false,
  }: { everyone?: boolean; owner?: unknown; now?: Date; limit?: number; dueLimit?: number; overdueOnly?: boolean } = {},
): Promise<TodayTasks> {
  const scope = everyone && user.role === "admin" ? "everyone" : "mine";
  let ownerFilter: { id: string; name: string } | null = null;
  if (scope === "everyone" && typeof owner === "string" && isUuid(owner)) {
    const [found] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, owner)).limit(1);
    if (found) ownerFilter = { id: found.id, name: displayName({ name: found.name, email: found.email }) ?? found.email };
  }
  const endOfToday = nextEasternMidnight(now);
  // Due by the end of the Eastern day (late or not), or paused (listed, never due): all of them, up to dueLimit.
  const dueSoon = overdueOnly
    ? and(lt(tasks.dueAt, now), sql`${tasks.pausedAt} is null`)!
    : or(lt(tasks.dueAt, endOfToday), sql`${tasks.pausedAt} is not null`)!;
  const base = () =>
    db
    .select({
      ...taskColumns,
      lead: {
        id: summaryColumns.id,
        organizationId: summaryColumns.organizationId,
        organizationName: summaryColumns.organizationName,
        personName: summaryColumns.personName,
        phone: summaryColumns.phone,
        workingEmail: summaryColumns.workingEmail,
        publishedEmailCandidate: leads.publishedEmailCandidate,
        agreedTime: leads.agreedTime,
        emailAllowed: summaryColumns.emailAllowed,
        doNotEmail: summaryColumns.doNotEmail,
        doNotCall: summaryColumns.doNotCall,
        dncPhoneReviewOpen: summaryColumns.dncPhoneReviewOpen,
        mailingAddress: summaryColumns.mailingAddress,
        assignedRepId: summaryColumns.assignedRepId,
        // Unit 3.26: "They answered" opens the outcome buttons on the row (done rule sales-small-fixes.md 1).
        status: summaryColumns.status,
        version: summaryColumns.version,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
      },
    })
    .from(tasks)
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(owners, eq(tasks.ownerId, owners.id))
    .leftJoin(creators, eq(tasks.createdById, creators.id))
    .leftJoin(completers, eq(tasks.completedById, completers.id))
    // Unit 3.7a-2: the step's track, for its name and email template.
    .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id));
  const open = (when: SQL) =>
    and(
      eq(tasks.status, "open"),
      notResting,
      // R06: no call or email work on a stopped contact (its custom tasks stay).
      taskNotStopped(),
      scope === "mine" ? eq(tasks.ownerId, user.id) : ownerFilter ? eq(tasks.ownerId, ownerFilter.id) : undefined,
      when,
    );
  const order = [asc(tasks.dueAt), asc(tasks.createdAt), asc(tasks.id)] as const;
  const [due, later] = await Promise.all([
    base().where(open(dueSoon)).orderBy(...order).limit(dueLimit + 1),
    overdueOnly ? [] : base().where(open(sql`not (${dueSoon})`)).orderBy(...order).limit(limit + 1),
  ]);
  const rows = [...due.slice(0, dueLimit), ...later.slice(0, limit)];

  const list: TodayTask[] = rows.map((row) => {
    const l = row.lead;
    const inTrash = Boolean(l.deletedAt || l.orgDeletedAt);
    // A lead the viewer may no longer see (since given to another rep): only
    // its name goes to the browser, not its contact details.
    const sees = canViewLead(user, l.assignedRepId ?? null);
    return {
      task: toView(row, user),
      lead: {
        id: l.id,
        organizationId: l.organizationId,
        organizationName: l.organizationName,
        personName: sees ? (l.personName ?? null) : null,
        phone: sees ? (l.phone ?? null) : null,
        workingEmail: sees ? (l.workingEmail ?? null) : null,
        // Run 3: "Confirm this address" and the invite step's meeting time (Prepare invite).
        publishedEmailCandidate: sees ? (l.publishedEmailCandidate ?? null) : null,
        agreedTime: sees && l.agreedTime ? new Date(l.agreedTime).toISOString() : null,
        emailAllowed: l.emailAllowed ?? "unknown",
        doNotEmail: Boolean(l.doNotEmail),
        doNotCall: Boolean(l.doNotCall),
        outreachBlock: outreachBlock({ doNotCall: Boolean(l.doNotCall), dncPhoneReviewOpen: Boolean(l.dncPhoneReviewOpen) }),
        mailingAddress: sees ? (l.mailingAddress ?? null) : null,
        assignedRepId: sees ? (l.assignedRepId ?? null) : null,
        status: sees ? l.status : undefined,
        version: sees ? (l.version ?? 1) : undefined,
        inTrash,
        canOpen: !inTrash && sees,
      },
    };
  });
  return {
    scope,
    now: now.toISOString(),
    tasks: list,
    truncated: later.length > limit,
    dueTruncated: due.length > dueLimit,
    canSeeEveryone: user.role === "admin",
    owner: ownerFilter,
  };
}
