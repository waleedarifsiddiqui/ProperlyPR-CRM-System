import { and, asc, count, eq, isNotNull, isNull, lt, lte, not, notInArray, or } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadOverdueNotices, leadTracks, leads, notificationSettings, organizations, tasks, users } from "@/db/schema";
import { easternMinuteOfDay, formatTimeOfDay, trackStep, type TrackKind, type TrackVariant } from "@/lib/follow-up";
import type { JobTrigger } from "@/lib/jobs";
import { CLOSED_STATUSES, RESTING_STATUSES } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { notContactStopped, taskNotStopped } from "./contact-stop";
import { publishNotificationsChanged } from "./events";
import type { Tx } from "./leads";
import {
  deleteOldReadNotifications,
  notifyLeadsOverdueInTx,
  notifyOverdueDigestInTx,
  notifyStepsDueInTx,
  READ_NOTIFICATION_DAYS,
  type DigestLine,
  type DueStep,
  type OverdueLead,
} from "./notifications";
import { loadDigestMinutes } from "./notification-settings";

/**
 * Notifications, part 2 (unit 3.2b; done rules `docs/done/notifications.md`
 * 1(c), 5, 7 and 9; docs/architecture.md "Notifications, part 2 (unit
 * 3.2b)"): the four scheduled jobs' work. They run on the in-app timer
 * (src/server/job-list.ts, src/server/jobs.ts), which claims each run so two
 * never overlap; each is also safe to repeat on its own (a run that dies
 * after its work but before recording it runs again):
 *
 * - `runLeadOverdueJob` (at every US Eastern midnight): every lead that is in
 *   the Overdue filter now (a due date before today, Eastern; an open status;
 *   not do not call; not in Trash) and hasn't been handled before is handled
 *   once, ever: its rep is told "Past its due date" (rule 1(c), rule 7). After
 *   downtime the catch-up run handles every lead the missed midnights would
 *   have. Unassigned leads are marked with nobody told.
 * - `runStepDueJob` (every 30 seconds): every open follow-up step whose due
 *   time has come and that hasn't been announced is announced once to its
 *   owner ("Follow-up due: Day 3 call, new time of day", rule 9(a)).
 * - `runOverdueDigestJob` (every minute; it acts once a day): at the time on
 *   Settings (default 9:00 AM ET), each admin gets one line per person with
 *   overdue follow-up steps ("Ali has 7 overdue follow-ups", rule 9(b)). The
 *   day is claimed in `notification_settings.last_digest_day`, so it goes
 *   once a day; after downtime only today's goes. Run now sends today's at
 *   once if it hasn't gone.
 * - `runNotificationCleanupJob` (at every US Eastern midnight): deletes read
 *   notifications older than 30 days; unread ones stay (rule 5).
 *
 * Every notification is written with the `...InTx` helpers in
 * src/server/notifications.ts and `notification.changed` is published after
 * the commit, so open bells update live (rule 3). Nothing leaves the app
 * (rule 4). No lead is written.
 */

export interface NotificationJobContext {
  db: Database;
  now: Date;
  trigger?: JobTrigger;
}

/** Rows handled per transaction. */
const BATCH = 1000;
/** A run handles at most this many batches; the rest wait for the next run. */
const MAX_BATCHES = 50;

const CLOSED = [...CLOSED_STATUSES];
/** Closed for now and (unit 4.1b) Won: their steps wait unannounced and aren't counted as overdue. */
const RESTING = [...RESTING_STATUSES];

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// --- Rule 1(c): past its due date -------------------------------------------------------

export async function runLeadOverdueJob({ db, now }: NotificationJobContext): Promise<Record<string, unknown>> {
  const today = easternDate(now);
  let handled = 0;
  let toldLeads = 0;
  const told = new Set<string>();
  for (let i = 0; i < MAX_BATCHES; i++) {
    // A lead whose stored due date (the imported cold step) has passed, minus the leads handled before.
    // Not Run 2's Overdue filter any more (that reads the shared obligation, src/server/obligation.ts);
    // this notice (notifications rule 1(c)) is unchanged in Run 2.
    const rows = await db
      .select({ leadId: leads.id, repId: leads.assignedRepId, dueDate: leads.dueDate })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(leadOverdueNotices, eq(leadOverdueNotices.leadId, leads.id))
      .where(
        and(
          lt(leads.dueDate, today),
          notInArray(leads.status, CLOSED),
          // R06: a stopped contact (do not call, or paused) is never a follow-up to chase.
          notContactStopped(),
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
          isNull(leadOverdueNotices.leadId),
        ),
      )
      .orderBy(asc(leads.id))
      .limit(BATCH);
    if (!rows.length) break;
    const items: OverdueLead[] = rows.map((r) => ({ leadId: r.leadId, repId: r.repId, dueDate: r.dueDate! }));
    const notified = await db.transaction((tx) => notifyLeadsOverdueInTx(tx, items));
    publishNotificationsChanged(notified);
    handled += items.length;
    toldLeads += items.filter((r) => r.repId).length;
    for (const id of notified) told.add(id);
    if (rows.length < BATCH) break;
  }
  return {
    summary: handled
      ? `${plural(toldLeads, "lead")} past ${toldLeads === 1 ? "its" : "their"} due date: told ${plural(told.size, "rep")}${
          handled > toldLeads ? `; ${plural(handled - toldLeads, "unassigned lead")}, nobody to tell` : ""
        }.`
      : "No lead went past its due date.",
    leads: handled,
    notifiedLeads: toldLeads,
    reps: told.size,
  };
}

// --- Rule 9(a): a follow-up step is due -------------------------------------------------

/**
 * A follow-up step, or (unit 3.27, next-step-always.md 4: "like steps") a lead's default next step after
 * Interested or Not connected: announced when due, counted in the admin digest and in the held-back count.
 */
function stepOrDefaultStep() {
  return or(isNotNull(tasks.trackId), isNotNull(tasks.defaultStep))!;
}

export async function runStepDueJob({ db, now }: NotificationJobContext): Promise<Record<string, unknown>> {
  let announced = 0;
  const told = new Set<string>();
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await db
      .select({
        id: tasks.id,
        title: tasks.title,
        trackStep: tasks.trackStep,
        trackKind: leadTracks.kind,
        trackVariant: leadTracks.variant,
      })
      .from(tasks)
      .innerJoin(leads, eq(tasks.leadId, leads.id))
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
      .where(
        and(
          eq(tasks.status, "open"),
          stepOrDefaultStep(),
          isNull(tasks.dueNotifiedAt),
          lte(tasks.dueAt, now),
          // Unit 5.5a (cadences.md 2): a step paused after a reply isn't due; it is announced once resumed.
          isNull(tasks.pausedAt),
          // Like the bell and Today: not on a lead in Trash, Closed for now or Won (a step there waits, unannounced).
          isNull(leads.deletedAt),
          isNull(organizations.deletedAt),
          notInArray(leads.status, RESTING),
          // R06: no step on a stopped contact is announced (do not call, paused, or an email step on a lead
          // marked do not email); `suppressedSteps` below records how many were held back.
          taskNotStopped(),
        ),
      )
      .orderBy(asc(tasks.dueAt), asc(tasks.id))
      .limit(BATCH);
    if (!rows.length) break;
    const steps: DueStep[] = rows.map((r) => {
      const step =
        r.trackKind && r.trackStep !== null ? trackStep(r.trackKind as TrackKind, r.trackVariant as TrackVariant, r.trackStep) : null;
      return { taskId: r.id, stepName: step?.name ?? r.title };
    });
    const result = await db.transaction((tx) => notifyStepsDueInTx(tx, steps, now));
    publishNotificationsChanged(result.notified);
    announced += result.announced;
    for (const id of result.notified) told.add(id);
    if (rows.length < BATCH) break;
  }
  // R06 (check R06-B, "a recorded suppression decision"): the due steps held back because their contact is
  // stopped, in the run's result (Settings → Scheduled jobs keeps the last one). They stay unannounced, so a
  // later run counts them again until the stop is lifted or the step is closed.
  const suppressed = await suppressedSteps(db, now);
  const held = suppressed ? ` ${plural(suppressed, "due step")} on stopped contacts held back.` : "";
  return {
    summary: announced
      ? `${plural(announced, "follow-up step")} came due: told ${plural(told.size, "person", "people")}.${held}`
      : `No follow-up step came due.${held}`,
    steps: announced,
    people: told.size,
    suppressed,
  };
}

/** R06: due, unannounced follow-up steps the step job leaves alone because their contact is stopped. */
async function suppressedSteps(db: Database, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(tasks)
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        eq(tasks.status, "open"),
        stepOrDefaultStep(),
        isNull(tasks.dueNotifiedAt),
        lte(tasks.dueAt, now),
        // Unit 5.5a: a paused step isn't held back by a contact stop; it isn't due at all.
        isNull(tasks.pausedAt),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        notInArray(leads.status, RESTING),
        not(taskNotStopped()),
      ),
    );
  return row?.n ?? 0;
}

// --- Rule 9(b): the admin digest --------------------------------------------------------

/**
 * Who has overdue follow-up steps now, and how many: open steps due before
 * `now` whose owner is known, on leads outside Trash and not Closed for now or Won
 * (as the bell counts; Today, filtered to the person, also lists their own
 * tasks and steps on leads in Trash, marked "In Trash", so its Overdue list
 * can hold more than the digest's count).
 */
export async function loadOverdueStepCounts(reader: Database | Tx, now: Date): Promise<{ ownerId: string; count: number }[]> {
  const rows = await reader
    .select({ ownerId: tasks.ownerId, count: count() })
    .from(tasks)
    .innerJoin(leads, eq(tasks.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        eq(tasks.status, "open"),
        stepOrDefaultStep(),
        isNotNull(tasks.ownerId),
        lt(tasks.dueAt, now),
        // Unit 5.5a (cadences.md 2): a step paused after a reply isn't overdue.
        isNull(tasks.pausedAt),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        notInArray(leads.status, RESTING),
        // R06: a step on a stopped contact isn't overdue work.
        taskNotStopped(),
      ),
    )
    .groupBy(tasks.ownerId);
  return rows.flatMap((r) => (r.ownerId && r.count > 0 ? [{ ownerId: r.ownerId, count: r.count }] : []));
}

export async function runOverdueDigestJob({ db, now, trigger = "timer" }: NotificationJobContext): Promise<Record<string, unknown>> {
  const today = easternDate(now);
  const minutes = await loadDigestMinutes(db);
  const at = formatTimeOfDay(minutes);
  // Run now sends today's digest straight away; the timer waits for the time on Settings.
  if (trigger !== "manual" && easternMinuteOfDay(now) < minutes) {
    return { summary: `Not yet: today's digest goes at ${at} ET.`, sent: false };
  }
  const outcome = await db.transaction(async (tx) => {
    await tx.insert(notificationSettings).values({ id: "default" }).onConflictDoNothing({ target: notificationSettings.id });
    // Claim today: only the run that moves the day forward sends it.
    const claimed = await tx
      .update(notificationSettings)
      .set({ lastDigestDay: today })
      .where(
        and(
          eq(notificationSettings.id, "default"),
          or(isNull(notificationSettings.lastDigestDay), lt(notificationSettings.lastDigestDay, today)),
        ),
      )
      .returning({ id: notificationSettings.id });
    if (!claimed.length) return null;
    const counts = await loadOverdueStepCounts(tx, now);
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.status, "approved")));
    const lines: DigestLine[] = admins.flatMap((a) => counts.map((c) => ({ adminId: a.id, repId: c.ownerId, count: c.count, day: today })));
    const written = await notifyOverdueDigestInTx(tx, lines);
    return { ...written, reps: counts.length, admins: admins.length };
  });
  if (!outcome) return { summary: "Today's digest has gone already.", sent: false };
  publishNotificationsChanged(outcome.notified);
  return {
    summary: outcome.reps
      ? `Sent today's digest: ${plural(outcome.reps, "person", "people")} with overdue follow-ups, to ${plural(outcome.notified.length, "admin")}.`
      : "Sent today's digest: nobody has overdue follow-ups, so there was nothing to send.",
    sent: true,
    reps: outcome.reps,
    admins: outcome.notified.length,
    lines: outcome.written,
  };
}

// --- Rule 5: retention ------------------------------------------------------------------

export async function runNotificationCleanupJob({ db, now }: NotificationJobContext): Promise<Record<string, unknown>> {
  const { deleted, userIds } = await deleteOldReadNotifications(db, now);
  publishNotificationsChanged(userIds);
  return {
    summary: deleted
      ? `Deleted ${plural(deleted, "read notification")} older than ${READ_NOTIFICATION_DAYS} days.`
      : `No read notifications older than ${READ_NOTIFICATION_DAYS} days.`,
    deleted,
  };
}
