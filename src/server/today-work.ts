import { and, asc, count, eq, inArray, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { salesDayBounds, type ObligationKind } from "@/lib/obligation";
import { arrangeTodayWork, FIRST_CALLS_SHOWN, todayRowsInOrder, type TodayWork, type TodayWorkItem, type TodayWorkKind } from "@/lib/today-work";
import { RESTING_STATUSES } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { now as clockNow } from "@/lib/clock";
import { rowTaskIds, todayOverdueCounts, todayTaskQueue, type TodayOverdueCounts } from "@/lib/today-overdue";
import { aiDraftReadySql } from "./ai-draft-ready";
import { requireUser, type CurrentUser } from "./auth";
import { notContactStopped } from "./contact-stop";
import { canViewLead } from "./lead-access";
import { displayName, summaryQuery, toSummary } from "./lead-summary";
import {
  leadStateSql,
  obligationDueAt,
  obligationKind,
  obligationMeetingAt,
  obligationOwnerId,
  obligationOwnerJoin,
  obligationOwners,
  obligationStep,
  obligationTask,
  obligationTaskJoin,
} from "./obligation";
import { visibleTo } from "./leads";
import { loadTodayTasks } from "./task-summary";
import { throwIfTestFault } from "./test-faults";

/**
 * Today (Run 4's R09, today-sections.md 2), read from Run 2's shared rule
 * (src/server/obligation.ts): one row per lead, its current obligation,
 * when that is due by the end of the Eastern sales day (late work included,
 * R02), plus the leads in the Never called state (R03's first calls, no due
 * date). Never from the stored cold step (the imported due date, the old
 * "Cold call 2" next step). A booked meeting due by the end of the day is
 * also listed at its own time, as an agreed time, when the lead's obligation
 * is one of the meeting's preparation steps (the invite, the day-before
 * confirmation, the morning call): so the header counts every meeting and a
 * passed one shows under missed agreed times (R02-C), while the step still
 * shows under emails or calls.
 *
 * Do-not-call and paused leads (a contact stop: no obligation; R06, unit
 * 3.30: `notContactStopped` from src/server/contact-stop.ts on every
 * section), emails to send on leads marked do not email
 * (`obligationEmailNotStopped`, as `taskNotStopped`), leads in Trash and
 * leads in Closed for now (follow-up.md 3) are left out. Scope: `mine` (the
 * default, and the only one for reps) is the person's own work: obligations
 * they own (a task's owner, or the lead's rep for a meeting or a first call)
 * on leads they may see. `everyone` (admins only) is the whole team's, each
 * row naming its owner, optionally narrowed to one person.
 */

/** Rows at most (the counts in the headings stay exact for first calls). */
const ROW_LIMIT = 600;

export interface TodayWorkOptions {
  /** Admins: the Everyone view. Ignored for reps (R09-C: a rep's Everyone view is unavailable). */
  everyone?: boolean;
  /** Admins in the Everyone view: one person's work (a user id). */
  ownerId?: unknown;
  now?: Date;
  /** False: leave first calls out (they are never overdue), for the sidebar's count. */
  firstCalls?: boolean;
  /** Rows each section query loads at most (tests only; default ROW_LIMIT). */
  rowLimit?: number;
}

/** Today's work for the signed-in person (see the file comment). */
export async function todayWork(options: TodayWorkOptions = {}): Promise<TodayWork> {
  const user = await requireUser();
  return loadTodayWork(await getDb(), user, options);
}

/**
 * The sidebar's Today badge (today-sections.md 2): how much of the person's own work is past its time.
 * Phase 8 (rep-workflow-fixes.md 1): both of the header's counts, overdue follow-ups and overdue tasks, from the
 * same loaders and the same rule (`todayOverdueCounts`, src/lib/today-overdue.ts), so the badge and the header agree.
 */
export async function todayOverdueFor(user: CurrentUser, now: Date = clockNow()): Promise<TodayOverdueCounts & { total: number }> {
  const db = await getDb();
  // First calls are never overdue.
  const [work, tasks] = await Promise.all([loadTodayWork(db, user, { firstCalls: false, now }), loadTodayTasks(db, user, { now, overdueOnly: true })]);
  const counts = todayOverdueCounts(work, todayTaskQueue(tasks.tasks, rowTaskIds(todayRowsInOrder(work)), now));
  return { ...counts, total: counts.followUps + counts.tasks };
}

/**
 * R06 (unit 3.30): the obligation isn't an email to send (an email step or an invite, both Send info) on a
 * lead marked do not email. The obligation's counterpart of `taskNotStopped` (src/server/contact-stop.ts);
 * the every-channel stop is `notContactStopped`, applied to every section.
 */
function obligationEmailNotStopped() {
  return sql`not (${obligationKind} in ('email', 'invite') and ${leads.doNotEmail} = true)`;
}

/** Today's row kind for an obligation kind (R09's sections; a meeting is never a call, R02-C). */
function todayKind(kind: ObligationKind): TodayWorkKind | null {
  switch (kind) {
    case "callback":
      return "callback";
    case "meeting":
      return "meeting";
    case "email":
    case "invite":
      return "email";
    case "follow_up_call":
    case "nurture_check_in":
      return "call";
    case "first_call":
      return "first_call";
    default:
      return null;
  }
}

/** `todayWork` for a person already signed in. */
export async function loadTodayWork(
  db: Database,
  user: CurrentUser,
  { everyone = false, ownerId = null, now = clockNow(), firstCalls = true, rowLimit = ROW_LIMIT }: TodayWorkOptions = {},
): Promise<TodayWork> {
  // Phase 8 (1C): a test can make this read fail, to check Today shows the failure and Try again.
  throwIfTestFault("today-work");
  const scope = everyone && user.role === "admin" ? "everyone" : "mine";
  let owner: { id: string; name: string } | null = null;
  if (scope === "everyone" && typeof ownerId === "string" && isUuid(ownerId)) {
    const [found] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1);
    if (found) owner = { id: found.id, name: displayName({ name: found.name, email: found.email }) ?? found.email };
  }
  /** Whose work: in Mine, the person; in Everyone, the chosen person or nobody in particular. */
  const whose = scope === "mine" ? user.id : (owner?.id ?? null);
  const { items, firstCallTotal, truncated } = await collectWorkItems(db, {
    visible: visibleTo(user),
    whose,
    canView: (assignedRepId) => canViewLead(user, assignedRepId),
    now,
    firstCalls,
    rowLimit,
  });
  const today = easternDate(now);

  // Unit 3.26 (done rule sales-small-fixes.md 6): the "AI draft ready" chip beside each email step's Write email,
  // read for the listed steps in one query (`aiDraftReadySql`, src/server/ai-draft-ready.ts).
  const emailSteps = items.flatMap((item) => (item.emailStep ? [item.emailStep] : []));
  if (emailSteps.length) {
    const ready = await db
      .select({ id: tasks.id, ready: aiDraftReadySql() })
      .from(tasks)
      .where(inArray(tasks.id, [...new Set(emailSteps.map((s) => s.taskId))]));
    const readyIds = new Set(ready.filter((r) => r.ready).map((r) => r.id));
    for (const step of emailSteps) step.aiDraftReady = readyIds.has(step.taskId);
  }

  const arranged = arrangeTodayWork(items, now, { firstCallsTotal: firstCallTotal });
  return {
    now: now.toISOString(),
    today,
    scope,
    canSeeEveryone: user.role === "admin",
    owner,
    truncated,
    ...arranged,
  };
}

interface CollectOptions {
  /** The leads the viewer may see (`visibleTo`), or every lead outside Trash for a team count. */
  visible: SQL;
  /** Whose work: one person's, or null for everyone's. */
  whose: string | null;
  /** Whether the viewer may work a lead with this rep (`canViewLead`). */
  canView: (assignedRepId: string | null) => boolean;
  now: Date;
  firstCalls: boolean;
  rowLimit?: number;
}

/** Today's rows before they are arranged into sections (see the file comment), and the first calls' total. */
async function collectWorkItems(
  db: Database,
  { visible, whose, canView, now, firstCalls, rowLimit = ROW_LIMIT }: CollectOptions,
): Promise<{ items: TodayWorkItem[]; firstCallTotal: number; truncated: boolean }> {
  const today = easternDate(now);
  // The end of the US Eastern sales day (the next Eastern midnight, unit 3.15).
  const { end: dayEnd } = salesDayBounds(today);
  // R06 (unit 3.30): a stopped contact (do not call, or paused by a do-not-call phone match) is in no section.
  // Closed for now and (unit 4.1b) Won are in none either (`RESTING_STATUSES`).
  const open = and(visible, notContactStopped(), notInArray(leads.status, [...RESTING_STATUSES]));
  const firstCallWhere = and(
    open,
    sql`${leadStateSql(today)} = 'never_called'`,
    whose ? eq(leads.assignedRepId, whose) : undefined,
  );

  const [meetingFetched, owedFetched, firstCallRows, firstCallTotal] = await Promise.all([
    summaryQuery(db, now)
      .where(
        and(
          open,
          sql`${obligationMeetingAt} < ${dayEnd.toISOString()}::timestamptz`,
          // The meeting itself is the obligation: already in owedRows. A stopped lead owes nothing.
          sql`${obligationKind} not in ('meeting', 'contact_stop', 'none')`,
          whose ? eq(leads.assignedRepId, whose) : undefined,
        ),
      )
      .orderBy(asc(obligationMeetingAt), asc(leads.id))
      .limit(rowLimit + 1),
    summaryQuery(db, now)
      .where(
        and(
          open,
          // R02: due by the end of the Eastern sales day, already late or not.
          sql`${obligationDueAt} < ${dayEnd.toISOString()}::timestamptz`,
          // R06 (unit 3.30, as `taskNotStopped` in src/server/contact-stop.ts): an email to send (Send info:
          // an email or an invite) on a lead marked do not email isn't work; its calls still are.
          obligationEmailNotStopped(),
          whose ? sql`${obligationOwnerId} = ${whose}` : undefined,
        ),
      )
      .orderBy(asc(obligationDueAt), asc(leads.id))
      .limit(rowLimit + 1),
    firstCalls
      ? summaryQuery(db, now)
          .where(firstCallWhere)
          .orderBy(asc(leads.createdAt), asc(organizations.name), asc(leads.id))
          .limit(FIRST_CALLS_SHOWN)
      : [],
    firstCalls
      ? db
          .select({ n: count() })
          .from(leads)
          .innerJoin(organizations, eq(leads.organizationId, organizations.id))
          .leftJoin(obligationTask, obligationTaskJoin)
          .leftJoin(obligationOwners, obligationOwnerJoin)
          .where(firstCallWhere)
      : [],
  ]);

  // Phase 8: one row past the limit is fetched only to tell whether any were left out.
  const meetingRows = meetingFetched.slice(0, rowLimit);
  const owedRows = owedFetched.slice(0, rowLimit);
  const items: TodayWorkItem[] = [];
  for (const row of meetingRows) {
    const lead = toSummary(row);
    if (!lead.agreedTime || !canView(lead.assignedRepId)) continue;
    items.push({
      kind: "meeting",
      taskId: null,
      owed: "Meeting at the agreed time",
      dueAt: lead.agreedTime,
      appointmentAt: null,
      invite: false,
      blocker: null,
      followUp: false,
      emailStep: null,
      ownerId: lead.assignedRepId,
      ownerName: lead.assignedRepName,
      lead,
    });
  }
  for (const row of [...owedRows, ...firstCallRows]) {
    const lead = toSummary(row);
    const obligation = lead.obligation;
    if (!obligation) continue;
    const kind = todayKind(obligation.kind);
    if (!kind) continue;
    // Owed by the person on a lead they may no longer see (since given to another rep): not theirs to work.
    if (!canView(lead.assignedRepId)) continue;
    const step = obligationStep(row);
    items.push({
      kind,
      taskId: obligation.taskId,
      owed: obligation.title ?? "First call",
      dueAt: obligation.dueAt,
      appointmentAt: obligation.kind === "meeting" ? null : obligation.appointmentAt,
      invite: obligation.kind === "invite",
      blocker: obligation.blocker,
      followUp: obligation.followUp,
      emailStep: obligation.taskId && step?.templateKey ? { taskId: obligation.taskId, title: obligation.title ?? step.title } : null,
      ownerId: obligation.ownerId,
      ownerName: obligation.ownerName,
      lead,
    });
  }

  // Phase 8: a section query that hit its limit may have left rows (and so overdue work) out; the page says so.
  const truncated = meetingFetched.length > rowLimit || owedFetched.length > rowLimit;
  return { items, firstCallTotal: firstCallTotal[0]?.n ?? 0, truncated };
}

/**
 * Unit 4.2 (the Overview's follow-up health, reporting.md 5 and 6): how much
 * work is past its time for each person, as Today's header counts it for an
 * admin's Everyone view narrowed to that person (`?tasks=everyone&owner=`),
 * which is where the Overview's numbers link. `total` is the Everyone view's
 * own count (work with no owner included). Read on the server only: the
 * Overview shows a rep the team average of these, never another person's
 * count. Each section query stops at ROW_LIMIT rows, overdue ones first.
 */
export async function overdueByOwner(db: Database, now: Date = clockNow()): Promise<{ byOwner: Map<string, number>; total: number }> {
  const { items } = await collectWorkItems(db, {
    visible: and(isNull(leads.deletedAt), isNull(organizations.deletedAt))!,
    whose: null,
    canView: () => true,
    now,
    firstCalls: false,
  });
  const arranged = arrangeTodayWork(items, now);
  const byOwner = new Map<string, number>();
  let total = 0;
  for (const row of todayRowsInOrder(arranged)) {
    if (!row.overdue) continue;
    total += 1;
    if (row.ownerId) byOwner.set(row.ownerId, (byOwner.get(row.ownerId) ?? 0) + 1);
  }
  return { byOwner, total };
}
