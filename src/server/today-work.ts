import { and, asc, count, eq, isNotNull, lt, ne, notExists, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, leadStatusHistory, leadTracks, leads, organizations, reviewItems, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { arrangeTodayWork, FIRST_CALLS_SHOWN, type TodayWork, type TodayWorkItem } from "@/lib/today-work";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { aiDraftReadySql } from "./ai-draft-ready";
import { requireUser, type CurrentUser } from "./auth";
import { notContactStopped, taskNotStopped } from "./contact-stop";
import { canViewLead } from "./lead-access";
import { displayName, summaryColumns, toSummary } from "./lead-summary";
import { owners, taskStepInfo } from "./tasks";
import { visibleTo } from "./leads";

/**
 * Run 4, R09 (done rules second-walkthrough-runs.md R09, today-sections.md 2):
 * everything Today lists, from ONE function. Run 2 will extend this into the
 * shared obligation function ("one source for what is next"); for now it
 * reads, in US Eastern time and never from the imported due date:
 *
 *  - open tasks due by the end of the Eastern sales day (late ones too): the
 *    follow-up engine's steps and the tasks people add (custom tasks aside,
 *    which stay under "Later and other tasks"). A Callback requested track's
 *    first step ("Call at the agreed time") is an agreed time; email steps
 *    (Send info) are emails to send; the rest are follow-up calls;
 *  - meetings agreed on leads (status Meeting booked with its time, which a
 *    calendar booking sets too) up to the end of the sales day: missed once
 *    the time has passed, upcoming before it;
 *  - first calls: leads with an owner, a usable phone (not do not call, not
 *    paused by a do-not-call phone match), no call on record and no outcome
 *    ever logged, still New and with no follow-up running. Run 2 refines this
 *    (R03).
 *
 * Do-not-call leads, leads in Trash and leads in Closed for now (follow-up.md
 * 3) are left out. R06: so are leads paused by a do-not-call phone match (a
 * contact stop on every channel), and emails to send on leads marked do not
 * email (`notContactStopped`, src/server/contact-stop.ts). Scope: `mine` (the default, and the only one for reps) is
 * the person's own work: tasks they own and leads assigned to them.
 * `everyone` (admins only) is the whole team's, each row naming its owner,
 * optionally narrowed to one person (`ownerId`).
 */

/** Rows per section at most (the counts in the headings stay exact for first calls). */
const ROW_LIMIT = 200;

export interface TodayWorkOptions {
  /** Admins: the Everyone view. Ignored for reps (R09-C: a rep's Everyone view is unavailable). */
  everyone?: boolean;
  /** Admins in the Everyone view: one person's work (a user id). */
  ownerId?: unknown;
  now?: Date;
  /** False: leave first calls out (they are never overdue), for the sidebar's count. */
  firstCalls?: boolean;
}

/** Today's work for the signed-in person (see the file comment). */
export async function todayWork(options: TodayWorkOptions = {}): Promise<TodayWork> {
  const user = await requireUser();
  return loadTodayWork(await getDb(), user, options);
}

/** The sidebar's Today badge (today-sections.md 2): how much of the person's own work is past its time. */
export async function todayOverdueFor(user: CurrentUser): Promise<number> {
  // The same function as the page, so the badge and Today's header agree; first calls are never overdue.
  return (await loadTodayWork(await getDb(), user, { firstCalls: false })).overdue;
}

/** `todayWork` for a person already signed in. */
export async function loadTodayWork(
  db: Database,
  user: CurrentUser,
  { everyone = false, ownerId = null, now = new Date(), firstCalls = true }: TodayWorkOptions = {},
): Promise<TodayWork> {
  const scope = everyone && user.role === "admin" ? "everyone" : "mine";
  let owner: { id: string; name: string } | null = null;
  if (scope === "everyone" && typeof ownerId === "string" && isUuid(ownerId)) {
    const [found] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1);
    if (found) owner = { id: found.id, name: displayName({ name: found.name, email: found.email }) ?? found.email };
  }
  /** Whose work: in Mine, the person; in Everyone, the chosen person or nobody in particular. */
  const whose = scope === "mine" ? user.id : (owner?.id ?? null);
  const today = easternDate(now);
  const dayEnd = easternInstant(addDays(today, 1));
  // R06: a stopped contact (do not call, or paused by a do-not-call phone match) is in no section.
  const open = and(visibleTo(user), notContactStopped(), ne(leads.status, "closed_for_now"));

  const [taskRows, meetingRows, firstCallRows, firstCallTotal] = await Promise.all([
    db
      .select({
        ...summaryColumns,
        taskId: tasks.id,
        taskTitle: tasks.title,
        taskType: tasks.type,
        dueAt: tasks.dueAt,
        taskOwnerId: tasks.ownerId,
        taskOwnerName: owners.name,
        taskOwnerEmail: owners.email,
        trackId: tasks.trackId,
        trackStep: tasks.trackStep,
        trackKind: leadTracks.kind,
        trackVariant: leadTracks.variant,
        // Unit 3.26 (done rule sales-small-fixes.md 6): the "AI draft ready" chip.
        aiDraftReady: aiDraftReadySql(),
      })
      .from(tasks)
      .innerJoin(leads, eq(tasks.leadId, leads.id))
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(users, eq(leads.assignedRepId, users.id))
      .leftJoin(owners, eq(tasks.ownerId, owners.id))
      .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
      .where(
        and(
          open,
          eq(tasks.status, "open"),
          ne(tasks.type, "custom"),
          lt(tasks.dueAt, dayEnd),
          // R06: an email to send on a lead marked do not email isn't work (its calls still are).
          taskNotStopped(),
          whose ? eq(tasks.ownerId, whose) : undefined,
        ),
      )
      .orderBy(asc(tasks.dueAt), asc(tasks.id))
      .limit(ROW_LIMIT * 3),
    db
      .select(summaryColumns)
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(users, eq(leads.assignedRepId, users.id))
      .where(
        and(
          open,
          eq(leads.status, "meeting_booked"),
          isNotNull(leads.agreedTime),
          lt(leads.agreedTime, dayEnd),
          whose ? eq(leads.assignedRepId, whose) : undefined,
        ),
      )
      .orderBy(asc(leads.agreedTime), asc(leads.id))
      .limit(ROW_LIMIT),
    firstCalls
      ? db
          .select(summaryColumns)
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .leftJoin(users, eq(leads.assignedRepId, users.id))
          .where(firstCallWhere(open, whose))
          .orderBy(asc(leads.createdAt), asc(organizations.name), asc(leads.id))
          .limit(FIRST_CALLS_SHOWN)
      : [],
    firstCalls
      ? db
          .select({ n: count() })
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .where(firstCallWhere(open, whose))
      : [],
  ]);

  const items: TodayWorkItem[] = [];
  for (const row of taskRows) {
    // A task the person owns on a lead they may no longer see (since given to another rep) isn't theirs to work.
    if (!canViewLead(user, row.assignedRepId ?? null)) continue;
    const agreed = row.trackKind === "callback" && row.trackStep === 0;
    const step = taskStepInfo({ trackId: row.trackId, trackStep: row.trackStep }, row.trackKind ?? null, row.trackVariant ?? null);
    items.push({
      kind: agreed ? "callback" : row.taskType === "send_info" ? "email" : "call",
      taskId: row.taskId,
      owed: row.taskTitle,
      dueAt: row.dueAt.toISOString(),
      followUp: row.trackId !== null,
      emailStep: step?.templateKey ? { taskId: row.taskId, title: row.taskTitle, aiDraftReady: Boolean(row.aiDraftReady) } : null,
      ownerId: row.taskOwnerId,
      ownerName: row.taskOwnerEmail ? displayName({ name: row.taskOwnerName ?? null, email: row.taskOwnerEmail }) : null,
      lead: toSummary(row),
    });
  }
  for (const row of meetingRows) {
    const lead = toSummary(row);
    items.push({
      kind: "meeting",
      taskId: null,
      owed: "Meeting at the agreed time",
      dueAt: lead.agreedTime,
      followUp: false,
      emailStep: null,
      ownerId: lead.assignedRepId,
      ownerName: lead.assignedRepName,
      lead,
    });
  }
  for (const row of firstCallRows) {
    const lead = toSummary(row);
    items.push({
      kind: "first_call",
      taskId: null,
      owed: "First call",
      dueAt: null,
      followUp: false,
      emailStep: null,
      ownerId: lead.assignedRepId,
      ownerName: lead.assignedRepName,
      lead,
    });
  }

  const arranged = arrangeTodayWork(items, now, { firstCallsTotal: firstCallTotal[0]?.n ?? 0 });
  return {
    now: now.toISOString(),
    today,
    scope,
    canSeeEveryone: user.role === "admin",
    owner,
    ...arranged,
  };
}

/**
 * R09's first calls for now (Run 2 refines them, R03): an owner (the person
 * in Mine), a usable phone, not paused by a do-not-call phone match, still
 * New, no call on record, no outcome ever logged and no follow-up running.
 */
function firstCallWhere(open: ReturnType<typeof and>, whose: string | null) {
  return and(
    open,
    whose ? eq(leads.assignedRepId, whose) : isNotNull(leads.assignedRepId),
    isNotNull(leads.phone),
    eq(leads.status, "new"),
    notExists(
      sql`(select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id} and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`,
    ),
    notExists(sql`(select 1 from ${calls} where ${calls.leadId} = ${leads.id})`),
    notExists(
      sql`(select 1 from ${leadStatusHistory} where ${leadStatusHistory.leadId} = ${leads.id} and ${leadStatusHistory.logsOutcome})`,
    ),
    notExists(sql`(select 1 from ${leadTracks} where ${leadTracks.leadId} = ${leads.id} and ${leadTracks.status} = 'active')`),
  );
}
