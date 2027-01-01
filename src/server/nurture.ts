import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { calls, leadEmailMessages, leadEmails, leadStatusHistory, leadTracks, leads, organizations, receivedEmails, tasks, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { isLeadState } from "@/lib/obligation";
import { outreachBlock } from "@/lib/outreach";
import { easternDate } from "@/lib/time";
import { newestContact, NURTURE_PAGE_SIZE, NURTURE_UNASSIGNED, type NurtureList, type NurtureQuery, type NurtureRow } from "@/lib/nurture";
import { requireUser, type CurrentUser } from "./auth";
import { contactStoppedSql, notContactStopped } from "./contact-stop";
import { displayName } from "./lead-summary";
import { leadStateSql, obligationTask, obligationTaskJoin } from "./obligation";
import { visibleTo } from "./leads";

/**
 * The Nurture page (unit 3.7d; done rules docs/done/nurture.md 1–4): every
 * lead whose status is Nurture that the person may see (`visibleTo`: admins
 * every lead, reps their own and unassigned ones), with its owner, its last
 * contact (see `ContactKind` in src/lib/nurture.ts for what counts), the open
 * check-in of its running nurture track and how many check-ins are done,
 * soonest check-in first (leads with none running last).
 *
 * Read-only: one SELECT, no writes, nothing published. The nurture track
 * itself (src/server/follow-up.ts) is untouched.
 */

const reps = alias(users, "nurture_reps");
const stepOwners = alias(users, "nurture_step_owners");

function timeOrNull(value: unknown): Date | string | null {
  return value instanceof Date || typeof value === "string" ? value : null;
}

export async function listNurture(query: Partial<NurtureQuery> = {}): Promise<NurtureList> {
  const user = await requireUser();
  const db = await getDb();
  return loadNurture(db, user, query);
}

export async function loadNurture(
  db: Database,
  user: Pick<CurrentUser, "id" | "role">,
  { owner = null, limit = NURTURE_PAGE_SIZE }: Partial<NurtureQuery>,
  now: Date = new Date(),
): Promise<NurtureList> {
  const scope = user.role === "admin" ? "everyone" : "mine";
  let ownerFilter: { id: string; name: string } | null = null;
  if (scope === "everyone" && owner === NURTURE_UNASSIGNED) {
    ownerFilter = { id: NURTURE_UNASSIGNED, name: "Unassigned" };
  } else if (scope === "everyone" && isUuid(owner)) {
    const [found] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, owner)).limit(1);
    if (found) ownerFilter = { id: found.id, name: displayName(found) ?? found.email };
  }
  const take = Math.max(1, Math.min(limit, 1000));

  // The open check-in: the open step of the lead's running nurture track (one at a time; the soonest if anything left two).
  // Unit 5.5a: running includes a track paused after a reply; its check-in is listed as paused, not due.
  const nextCheckIn = db
    .select({
      taskId: tasks.id,
      title: tasks.title,
      dueAt: tasks.dueAt,
      ownerId: tasks.ownerId,
      pausedBy: sql<string | null>`case when ${tasks.pausedAt} is not null then coalesce(${leadTracks.pausedBy}, 'Someone') end`.as("next_paused_by"),
    })
    .from(tasks)
    .innerJoin(leadTracks, eq(leadTracks.id, tasks.trackId))
    .where(
      and(
        eq(tasks.leadId, leads.id),
        eq(tasks.status, "open"),
        eq(leadTracks.kind, "nurture"),
        inArray(leadTracks.status, ["active", "paused"]),
      ),
    )
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(1)
    .as("next_check_in");

  const rows = await db
    .select({
      leadId: leads.id,
      organizationId: organizations.id,
      organizationName: organizations.name,
      personName: leads.personName,
      phone: leads.phone,
      mailingAddress: organizations.mailingAddress,
      doNotCall: leads.doNotCall,
      // Unit 3.26: the row's Call icon follows the contact stop (R06's one rule; the list leaves stopped leads out anyway).
      contactStopped: contactStoppedSql(),
      assignedRepId: leads.assignedRepId,
      // Run 2 (lead-states.md 2): the lead's one state, as on every list.
      state: leadStateSql(easternDate(now)),
      repName: reps.name,
      repEmail: reps.email,
      nextTaskId: nextCheckIn.taskId,
      nextTitle: nextCheckIn.title,
      nextDueAt: nextCheckIn.dueAt,
      nextPausedBy: nextCheckIn.pausedBy,
      stepOwnerName: stepOwners.name,
      stepOwnerEmail: stepOwners.email,
      // Check-ins done: done steps of every nurture track the lead has had (the 30/60-day one and a later 90-day one both count).
      checkInsDone: sql<number>`(
        select count(*) from ${tasks}
        inner join ${leadTracks} on ${leadTracks.id} = ${tasks.trackId}
        where ${tasks.leadId} = ${leads.id} and ${tasks.status} = 'done' and ${leadTracks.kind} = 'nurture'
      )`.mapWith(Number),
      // The last contact, one time per kind (src/lib/nurture.ts, `ContactKind`); the newest is picked below.
      lastCall: sql<Date | string | null>`(
        select max(coalesce(${calls.startedAt}, ${calls.createdAt})) from ${calls} where ${calls.leadId} = ${leads.id}
      )`,
      lastEmailSent: sql<Date | string | null>`(
        select max(${leadEmails.sentAt}) from ${leadEmails} where ${leadEmails.leadId} = ${leads.id}
      )`,
      lastEmailReceived: sql<Date | string | null>`(
        select max(${receivedEmails.receivedAt}) from ${receivedEmails} where ${receivedEmails.leadId} = ${leads.id}
      )`,
      lastInstantlyEmail: sql<Date | string | null>`(
        select max(${leadEmailMessages.messageAt}) from ${leadEmailMessages}
        where ${leadEmailMessages.leadId} = ${leads.id} and not ${leadEmailMessages.isAutoReply}
      )`,
      lastOutcome: sql<Date | string | null>`(
        select max(${leadStatusHistory.createdAt}) from ${leadStatusHistory}
        where ${leadStatusHistory.leadId} = ${leads.id}
          and ${leadStatusHistory.kind} = 'status_change'
          and ${leadStatusHistory.logsOutcome}
      )`,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(reps, eq(leads.assignedRepId, reps.id))
    .leftJoinLateral(nextCheckIn, sql`true`)
    .leftJoin(stepOwners, eq(nextCheckIn.ownerId, stepOwners.id))
    .leftJoin(obligationTask, obligationTaskJoin)
    .where(
      and(
        eq(leads.status, "nurture"),
        visibleTo(user),
        // R06: Nurture check-ins are work, so a stopped contact (do not call, or paused) isn't listed, even
        // with the status Nurture; it stays on its record, on Do Not Call and in search.
        notContactStopped(),
        ownerFilter === null
          ? undefined
          : ownerFilter.id === NURTURE_UNASSIGNED
            ? isNull(leads.assignedRepId)
            : eq(leads.assignedRepId, ownerFilter.id),
      ),
    )
    .orderBy(sql`${nextCheckIn.dueAt} asc nulls last`, asc(organizations.name), asc(leads.id))
    .limit(take);

  const items: NurtureRow[] = rows.map((r) => ({
    lead: {
      id: r.leadId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      personName: r.personName,
      phone: r.phone,
      mailingAddress: r.mailingAddress,
      doNotCall: Boolean(r.doNotCall),
      outreachBlock: outreachBlock({ doNotCall: Boolean(r.doNotCall), dncPhoneReviewOpen: Boolean(r.contactStopped) }),
      assignedRepId: r.assignedRepId,
      ownerName: r.repEmail ? displayName({ name: r.repName, email: r.repEmail }) : null,
      state: isLeadState(r.state) ? r.state : undefined,
    },
    lastContact: newestContact({
      call: timeOrNull(r.lastCall),
      email_sent: timeOrNull(r.lastEmailSent),
      email_received: timeOrNull(r.lastEmailReceived),
      instantly_email: timeOrNull(r.lastInstantlyEmail),
      outcome: timeOrNull(r.lastOutcome),
    }),
    nextCheckIn:
      r.nextTaskId && r.nextDueAt
        ? {
            taskId: r.nextTaskId,
            title: r.nextTitle ?? "Nurture check-in",
            dueAt: new Date(r.nextDueAt).toISOString(),
            stepOwnerName: r.stepOwnerEmail ? displayName({ name: r.stepOwnerName, email: r.stepOwnerEmail }) : null,
            pausedBy: r.nextPausedBy ?? null,
          }
        : null,
    checkInsDone: r.checkInsDone,
  }));
  return { scope, owner: ownerFilter, now: now.toISOString(), rows: items, total: rows[0]?.total ?? 0, limit: take };
}
