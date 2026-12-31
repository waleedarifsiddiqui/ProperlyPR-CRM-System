import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { leadOverdueNotices, leads, leadTracks, notifications, organizations, scheduledJobs, tasks, users, type User } from "@/db/schema";
import { trackStep } from "@/lib/follow-up";
import { notificationByline, notificationSubject, notificationTitle, todayForRepHref } from "@/lib/notifications";
import { parseDigestTime } from "@/lib/notification-digest";
import { addDays, easternInstant, nextEasternMidnight } from "@/lib/time";
import { ForbiddenError, InvalidInputError } from "@/server/errors";
import { subscribeToEvents } from "@/server/events";
import { runJobNow } from "@/server/job-admin";
import {
  LEAD_OVERDUE_JOB,
  NOTIFICATION_CLEANUP_JOB,
  OVERDUE_DIGEST_JOB,
  SCHEDULED_JOBS,
  scheduledJob,
  STEP_DUE_INTERVAL_MS,
  STEP_DUE_JOB,
} from "@/server/job-list";
import { loadJobViews, runDueJobs, runJob } from "@/server/jobs";
import { runLeadOverdueJob, runNotificationCleanupJob, runOverdueDigestJob, runStepDueJob } from "@/server/notification-jobs";
import { getDigestMinutes, saveDigestTime } from "@/server/notification-settings";
import { loadLeadNotifications, notifyStepsDueInTx } from "@/server/notifications";
import { getTodayTasks } from "@/server/task-summary";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 3.2b: notifications, part 2 (done rules docs/done/notifications.md
 * 1(c), 5, 7 and 9), the four scheduled jobs against a real in-memory
 * database:
 *
 * - 1(c) + 7: a lead past its due date at the Eastern midnight tells its rep
 *   once, ever, even when the date is moved and missed again and after the
 *   read notification is deleted; catch-up after missed midnights; the
 *   Overdue filter's exclusions (closed, do not call, Trash); unassigned
 *   leads tell nobody;
 * - 9(a): a follow-up step reaching its due time tells its owner once,
 *   naming the step and the lead; a plain task doesn't;
 * - 9(b): at the time on Settings each admin gets one line per person with
 *   overdue steps, once a day; nobody with none; reps get nothing; catch-up
 *   announces only today's; Run now sends at once; the time is admins' only;
 *   the line opens Today filtered to the rep;
 * - 5: read notifications older than 30 days are deleted, unread kept;
 * - every job is in the registry, live (`notification.changed`) and private.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", async () => {
  const { ForbiddenError: Forbidden } = await import("@/server/errors");
  return {
    requireUser: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      return session.user;
    }),
    requireAdmin: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      if (session.user.role !== "admin") throw new Forbidden();
      return session.user;
    }),
  };
});
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

const db = setupTestDb();
type Person = Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeUser(label: string, values: Partial<Pick<User, "name" | "role" | "status">> = {}): Promise<Person> {
  const email = `njobs.${label}${++n}@properlypr.com`;
  await db()
    .insert(users)
    .values({ email, name: values.name ?? `${label[0].toUpperCase()}${label.slice(1)}${n}`, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

async function makeLead(
  repId: string | null,
  values: { dueDate?: string | null; status?: "new" | "not_interested" | "closed_for_now" | "do_not_call"; deleted?: boolean; name?: string } = {},
) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: values.name ?? `Jobs test ${++n}`, assignedRepId: repId, deletedAt: values.deleted ? new Date() : null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      assignedRepId: repId,
      status,
      doNotCall: status === "do_not_call",
      dueDate: values.dueDate ?? null,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return { org, lead };
}

/** A lead on the No answer track whose open step (Day 3 call by default) is due `dueAt`, for `ownerId`. */
async function makeStep(
  ownerId: string | null,
  dueAt: Date,
  options: { kind?: "no_answer" | "nurture"; step?: number; deleted?: boolean; name?: string } = {},
) {
  const { org, lead } = await makeLead(ownerId, { deleted: options.deleted, name: options.name });
  const kind = options.kind ?? "no_answer";
  const def = trackStep(kind, null, options.step ?? 0)!;
  const [track] = await db().insert(leadTracks).values({ leadId: lead.id, kind, dayOne: "2027-01-01", stepIndex: def.index }).returning();
  const [task] = await db()
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: org.id,
      ownerId,
      type: def.taskType,
      title: def.title,
      note: def.note,
      dueAt,
      trackId: track.id,
      trackStep: def.index,
    })
    .returning();
  return { org, lead, task, def };
}

async function rowsFor(userId: string) {
  return db().select().from(notifications).where(eq(notifications.userId, userId));
}

/** Runs `work`, collecting the user ids of every `notification.changed` published meanwhile. */
async function capture<T>(work: () => Promise<T>): Promise<{ result: T; notified: string[] }> {
  const notified: string[] = [];
  const stop = subscribeToEvents((e) => {
    if (e.type === "notification.changed") notified.push(...e.userIds);
  });
  try {
    return { result: await work(), notified };
  } finally {
    stop();
  }
}

const at = (day: string, hour = 0, minute = 0, second = 0) => new Date(easternInstant(day, hour, minute).getTime() + second * 1000);

beforeAll(async () => {
  session.db = db();
});

// --- Rule 1(c) and rule 7 ------------------------------------------------------------------

describe("past its due date, at the Eastern midnight (rules 1(c) and 7)", () => {
  const D = "2027-01-11";

  it("tells the lead's rep once, opening the lead and naming it; the Overdue filter's exclusions and unassigned leads tell nobody", async () => {
    const rep = await makeUser("rep");
    const other = await makeUser("other");
    const overdue = await makeLead(rep.id, { dueDate: addDays(D, -1), name: "Bayside Physical Therapy" });
    const dueToday = await makeLead(rep.id, { dueDate: D });
    await makeLead(rep.id, { dueDate: addDays(D, -1), status: "not_interested" });
    await makeLead(rep.id, { dueDate: addDays(D, -1), status: "closed_for_now" });
    await makeLead(rep.id, { dueDate: addDays(D, -1), status: "do_not_call" });
    const trashed = await makeLead(rep.id, { dueDate: addDays(D, -1), deleted: true });
    const unassigned = await makeLead(null, { dueDate: addDays(D, -1) });

    // A second before midnight, the lead isn't overdue yet: nothing.
    expect((await runLeadOverdueJob({ db: db(), now: at(addDays(D, -1), 23, 59, 59) })).leads).toBe(0);
    expect(await rowsFor(rep.id)).toEqual([]);

    const { result, notified } = await capture(() => runLeadOverdueJob({ db: db(), now: at(D, 0, 0, 5) }));
    expect(notified).toEqual([rep.id]);
    expect(result).toMatchObject({ leads: 2, notifiedLeads: 1, reps: 1 });
    const rows = await rowsFor(rep.id);
    expect(rows).toEqual([expect.objectContaining({ kind: "lead_overdue", leadId: overdue.lead.id, readAt: null, details: { dueDate: addDays(D, -1) } })]);
    expect(await rowsFor(other.id)).toEqual([]);
    // The unassigned one is handled with nobody told; the excluded ones aren't handled at all.
    const marks = await db().select().from(leadOverdueNotices);
    expect(marks.find((m) => m.leadId === unassigned.lead.id)).toMatchObject({ userId: null, dueDate: addDays(D, -1) });
    expect(marks.find((m) => m.leadId === overdue.lead.id)).toMatchObject({ userId: rep.id });
    expect(marks.find((m) => m.leadId === trashed.lead.id)).toBeUndefined();
    expect(marks.find((m) => m.leadId === dueToday.lead.id)).toBeUndefined();

    // In the bell: "Past its due date", the organization, when it was due, in PKT; it opens the lead.
    const list = await loadLeadNotifications(db(), rep);
    expect(list.unread).toBe(1);
    const item = list.items[0];
    expect(item).toMatchObject({ kind: "lead_overdue", leadId: overdue.lead.id, leadName: "Bayside Physical Therapy", canOpen: true, dueDate: addDays(D, -1) });
    expect(notificationTitle(item)).toBe("Past its due date");
    expect(notificationSubject(item)).toBe("Bayside Physical Therapy");
    expect(notificationByline(item)).toMatch(/^Was due Jan 10 · .+ PKT$/);
    // Only the rep's: another person (an admin too) doesn't see it.
    const admin = await makeUser("admin", { role: "admin" });
    expect((await loadLeadNotifications(db(), admin)).items.filter((i) => i.leadId === overdue.lead.id)).toEqual([]);

    // A second run, the same night or later, tells nobody again.
    const again = await capture(() => runLeadOverdueJob({ db: db(), now: at(D, 0, 1) }));
    expect(again.notified).not.toContain(rep.id);
    expect(await rowsFor(rep.id)).toHaveLength(1);
  });

  it("once per lead: moved and missed again, and after the read notification is deleted 30 days on, it never fires again", async () => {
    const rep = await makeUser("rep");
    const { lead } = await makeLead(rep.id, { dueDate: addDays(D, -1) });
    await runLeadOverdueJob({ db: db(), now: at(D, 0, 0, 5) });
    expect(await rowsFor(rep.id)).toHaveLength(1);
    await db().update(notifications).set({ readAt: at(D, 9) }).where(eq(notifications.userId, rep.id));

    // The rep moves the date two days on; it passes again.
    await db().update(leads).set({ dueDate: addDays(D, 2) }).where(eq(leads.id, lead.id));
    await runLeadOverdueJob({ db: db(), now: at(addDays(D, 1), 0, 0, 5) });
    await runLeadOverdueJob({ db: db(), now: at(addDays(D, 3), 0, 0, 5) });
    expect(await rowsFor(rep.id)).toHaveLength(1);

    // 30 days later the read notification is deleted; the lead is still past its (moved) date: still nothing.
    await runNotificationCleanupJob({ db: db(), now: at(addDays(D, 40), 0, 0, 5) });
    expect(await rowsFor(rep.id)).toHaveLength(0);
    await runLeadOverdueJob({ db: db(), now: at(addDays(D, 41), 0, 0, 5) });
    expect(await rowsFor(rep.id)).toHaveLength(0);
  });

  it("catch-up: after three midnights missed, the first run tells the rep about each lead those midnights would have", async () => {
    const rep = await makeUser("rep");
    const day = "2027-01-20";
    const a = await makeLead(rep.id, { dueDate: day });
    const b = await makeLead(rep.id, { dueDate: addDays(day, 1) });
    const c = await makeLead(rep.id, { dueDate: addDays(day, 2) });
    const notYet = await makeLead(rep.id, { dueDate: addDays(day, 3) });
    const job = scheduledJob(LEAD_OVERDUE_JOB)!;
    // The job last ran the evening of `day`; its next run was due at midnight; the server was off until 3 days later.
    await runJob(db(), job, { trigger: "timer", force: true, now: () => at(day, 20) });
    const [row] = await db().select().from(scheduledJobs).where(eq(scheduledJobs.name, LEAD_OVERDUE_JOB));
    expect(row.nextRunAt?.toISOString()).toBe(at(addDays(day, 1)).toISOString());
    const outcomes = await runDueJobs(db(), [job], { trigger: "startup", now: () => at(addDays(day, 3), 8) });
    expect(outcomes[LEAD_OVERDUE_JOB]).toMatchObject({ ran: true, ok: true });
    const leadIds = (await rowsFor(rep.id)).map((r) => r.leadId).sort();
    expect(leadIds).toEqual([a.lead.id, b.lead.id, c.lead.id].sort());
    expect(leadIds).not.toContain(notYet.lead.id);
  });
});

// --- Rule 9(a) -----------------------------------------------------------------------------

describe("a follow-up step reaches its due time (rule 9(a))", () => {
  const due = at("2027-02-03", 11);

  it("tells its owner once, naming the step and the lead and opening the lead; not before; a plain task never", async () => {
    const rep = await makeUser("rep");
    const { lead, task, def } = await makeStep(rep.id, due, { name: "Bayside Physical Therapy" });
    // A task the rep added (not a follow-up step), due at the same time.
    await db().insert(tasks).values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: rep.id, type: "custom", title: "My own", dueAt: due });
    // A step on a lead in Trash waits, unannounced.
    const trashed = await makeStep(rep.id, due, { deleted: true });

    await runStepDueJob({ db: db(), now: new Date(due.getTime() - 60_000) });
    expect(await rowsFor(rep.id)).toEqual([]);

    const { result, notified } = await capture(() => runStepDueJob({ db: db(), now: new Date(due.getTime() + 5_000) }));
    expect(notified).toEqual([rep.id]);
    expect(result).toMatchObject({ steps: 1, people: 1 });
    expect(await rowsFor(rep.id)).toEqual([
      expect.objectContaining({ kind: "step_due", leadId: lead.id, taskId: task.id, details: { stepName: def.name } }),
    ]);
    const item = (await loadLeadNotifications(db(), rep)).items[0];
    expect(notificationTitle(item)).toBe("Follow-up due: Day 3 call, new time of day");
    expect(notificationSubject(item)).toBe("Bayside Physical Therapy");
    expect(item.canOpen).toBe(true);
    const [marked] = await db().select({ dueNotifiedAt: tasks.dueNotifiedAt }).from(tasks).where(eq(tasks.id, trashed.task.id));
    expect(marked.dueNotifiedAt).toBeNull();

    // Again a minute later, or with its due time moved on after it was announced: nothing more.
    await runStepDueJob({ db: db(), now: new Date(due.getTime() + 65_000) });
    await db().update(tasks).set({ dueAt: new Date(due.getTime() + 86_400_000) }).where(eq(tasks.id, task.id));
    await runStepDueJob({ db: db(), now: new Date(due.getTime() + 2 * 86_400_000) });
    expect(await rowsFor(rep.id)).toHaveLength(1);
  });

  it("a Nurture check-in months ahead is announced at its own due time; a deleted step's notification keeps its name", async () => {
    const rep = await makeUser("rep");
    const later = at("2027-05-04", 11);
    const { task } = await makeStep(rep.id, later, { kind: "nurture", step: 0 });
    await runStepDueJob({ db: db(), now: at("2027-05-04", 10, 59) });
    expect(await rowsFor(rep.id)).toEqual([]);
    await runStepDueJob({ db: db(), now: at("2027-05-04", 11, 0, 20) });
    expect((await rowsFor(rep.id)).map((r) => r.details)).toEqual([{ stepName: "Call and email after 30 days" }]);
    await db().delete(tasks).where(eq(tasks.id, task.id));
    const [row] = await rowsFor(rep.id);
    expect(row.taskId).toBeNull();
    expect(notificationTitle((await loadLeadNotifications(db(), rep)).items[0])).toBe("Follow-up due: Call and email after 30 days");
  });

  it("a step moved later between being found and being claimed isn't announced", async () => {
    const rep = await makeUser("rep");
    const { task, def } = await makeStep(rep.id, at("2027-02-04", 11));
    // Found as due at 11:00:30, then moved to tomorrow before the claim.
    await db().update(tasks).set({ dueAt: at("2027-02-05", 11) }).where(eq(tasks.id, task.id));
    const result = await db().transaction((tx) => notifyStepsDueInTx(tx, [{ taskId: task.id, stepName: def.name }], at("2027-02-04", 11, 0, 30)));
    expect(result).toEqual({ notified: [], announced: 0 });
    expect(await rowsFor(rep.id)).toEqual([]);
  });

  it("two runs at once announce a step once", async () => {
    const rep = await makeUser("rep");
    await makeStep(rep.id, at("2027-02-05", 11));
    const now = at("2027-02-05", 11, 0, 30);
    await Promise.all([runStepDueJob({ db: db(), now }), runStepDueJob({ db: db(), now })]);
    expect(await rowsFor(rep.id)).toHaveLength(1);
  });
});

// --- Rule 9(b) -----------------------------------------------------------------------------

describe("the admin digest of overdue follow-ups (rule 9(b))", () => {
  let admin1: Person;
  let admin2: Person;
  let ali: Person;
  let sara: Person;
  let nobody: Person;

  beforeAll(async () => {
    admin1 = await makeUser("admin", { role: "admin", name: "Waleed" });
    admin2 = await makeUser("admin", { role: "admin", name: "Hunza" });
    ali = await makeUser("rep", { name: "Ali" });
    sara = await makeUser("rep", { name: "Sara" });
    nobody = await makeUser("rep", { name: "Nobody" });
    // Ali: two overdue steps. Sara: one future step only. Nobody: an overdue step on a lead in Trash only.
    await makeStep(ali.id, at("2027-03-01", 11));
    await makeStep(ali.id, at("2027-03-02", 15));
    await makeStep(sara.id, at("2027-12-01", 11));
    await makeStep(nobody.id, at("2027-03-01", 11), { deleted: true });
  });

  async function digestFor(adminId: string, repId: string) {
    return db()
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, adminId), eq(notifications.kind, "overdue_digest"), eq(notifications.subjectUserId, repId)));
  }

  it("at the time on Settings (9:00 AM ET by default) each admin gets one line per person with overdue steps; once that day", async () => {
    const day = "2027-03-08";
    expect(await runOverdueDigestJob({ db: db(), now: at(day, 8, 59), trigger: "timer" })).toMatchObject({ sent: false, summary: "Not yet: today's digest goes at 9:00 AM ET." });
    expect(await digestFor(admin1.id, ali.id)).toEqual([]);

    const { result, notified } = await capture(() => runOverdueDigestJob({ db: db(), now: at(day, 9, 0, 10), trigger: "timer" }));
    expect(result).toMatchObject({ sent: true });
    expect(notified).toEqual(expect.arrayContaining([admin1.id, admin2.id]));
    expect(notified).not.toContain(ali.id);
    for (const admin of [admin1, admin2]) {
      expect(await digestFor(admin.id, ali.id)).toEqual([expect.objectContaining({ forDay: day, details: { count: 2 }, leadId: null })]);
      expect(await digestFor(admin.id, sara.id)).toEqual([]);
      expect(await digestFor(admin.id, nobody.id)).toEqual([]);
    }
    // Reps get nothing from this job.
    expect((await rowsFor(ali.id)).filter((r) => r.kind === "overdue_digest")).toEqual([]);
    expect((await rowsFor(sara.id)).filter((r) => r.kind === "overdue_digest")).toEqual([]);

    // In the admin's bell: "Ali has 2 overdue follow-ups", opening Today filtered to Ali.
    const item = (await loadLeadNotifications(db(), admin1)).items.find((i) => i.kind === "overdue_digest" && i.digest?.repName === "Ali")!;
    expect(notificationTitle(item)).toBe("Ali has 2 overdue follow-ups");
    expect(notificationSubject(item)).toBe("Ali's tasks on Today");
    expect(notificationByline(item)).toMatch(/^Daily digest · .+ PKT$/);
    expect(item).toMatchObject({ leadId: null, canOpen: true, digest: { you: false, count: 2, href: `/today?tasks=everyone&owner=${ali.id}` } });

    // Later the same day: nothing more, even for a person whose step has since become overdue.
    expect(await runOverdueDigestJob({ db: db(), now: at(day, 15), trigger: "timer" })).toMatchObject({ sent: false, summary: "Today's digest has gone already." });
    expect(await digestFor(admin1.id, ali.id)).toHaveLength(1);

    // The next day, again.
    await runOverdueDigestJob({ db: db(), now: at(addDays(day, 1), 9, 1), trigger: "timer" });
    expect((await digestFor(admin1.id, ali.id)).map((r) => r.forDay)).toEqual([day, addDays(day, 1)]);
  });

  it("catch-up after downtime sends only today's", async () => {
    const day = "2027-03-15";
    // Off since before the 13th: the run on the 15th sends the 15th's digest, nothing for the 13th or 14th.
    await runOverdueDigestJob({ db: db(), now: at(day, 10), trigger: "startup" });
    expect((await digestFor(admin1.id, ali.id)).map((r) => r.forDay)).toEqual(["2027-03-08", "2027-03-09", day]);
  });

  it("the time is admins' to set; a later time waits; Run now sends at once before it", async () => {
    session.user = ali;
    await expect(saveDigestTime({ time: "07:00" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getDigestMinutes()).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin1;
    await expect(saveDigestTime({ time: "25:00" })).rejects.toBeInstanceOf(InvalidInputError);
    expect(parseDigestTime({ time: "nope" })).toEqual({ ok: false, error: "Enter a time of day, like 09:00." });
    expect(await getDigestMinutes()).toBe(9 * 60);
    expect(await saveDigestTime({ time: "14:30" })).toBe(14 * 60 + 30);
    expect(await getDigestMinutes()).toBe(14 * 60 + 30);

    const day = "2027-03-16";
    expect(await runOverdueDigestJob({ db: db(), now: at(day, 9, 30), trigger: "timer" })).toMatchObject({ summary: "Not yet: today's digest goes at 2:30 PM ET." });
    // Run now (trigger "manual", through the registry) doesn't wait for the time; the timer at 2:30 PM then finds today's gone.
    const manual = await runJob(db(), scheduledJob(OVERDUE_DIGEST_JOB)!, { trigger: "manual", force: true, now: () => at(day, 9, 31) });
    expect(manual).toMatchObject({ ran: true, ok: true, result: { sent: true } });
    expect((await digestFor(admin1.id, ali.id)).map((r) => r.forDay)).toEqual(["2027-03-08", "2027-03-09", "2027-03-15", day]);
    expect(await runOverdueDigestJob({ db: db(), now: at(day, 14, 31), trigger: "timer" })).toMatchObject({ sent: false });
    expect(await digestFor(admin1.id, ali.id)).toHaveLength(4);
    await saveDigestTime({ time: "09:00" });
  });

  it("an admin's own overdue steps read “You have …” and open their own tasks", async () => {
    const boss = await makeUser("admin", { role: "admin", name: "Boss" });
    await makeStep(boss.id, at("2027-03-01", 11));
    await runOverdueDigestJob({ db: db(), now: at("2027-03-20", 9, 5), trigger: "timer" });
    const item = (await loadLeadNotifications(db(), boss)).items.find((i) => i.kind === "overdue_digest" && i.digest?.you)!;
    expect(notificationTitle(item)).toBe("You have 1 overdue follow-up");
    expect(notificationSubject(item)).toBe("Your tasks on Today");
    expect(item.digest?.href).toBe("/today");
    expect(todayForRepHref(ali.id, false)).toBe(`/today?tasks=everyone&owner=${ali.id}`);
  });

  it("Today, filtered to the rep: admins only; a rep's own view, or an id that isn't a person, is unfiltered", async () => {
    session.user = admin1;
    const filtered = await getTodayTasks({ everyone: true, owner: ali.id });
    expect(filtered.owner).toEqual({ id: ali.id, name: "Ali" });
    expect(filtered.tasks.length).toBe(2);
    expect(filtered.tasks.every((t) => t.task.ownerId === ali.id)).toBe(true);
    const all = await getTodayTasks({ everyone: true, owner: "00000000-0000-4000-8000-000000000000" });
    expect(all.owner).toBeNull();
    expect(all.tasks.some((t) => t.task.ownerId === sara.id)).toBe(true);
    session.user = sara;
    const mine = await getTodayTasks({ everyone: true, owner: ali.id });
    expect(mine).toMatchObject({ scope: "mine", owner: null });
    expect(mine.tasks.every((t) => t.task.ownerId === sara.id)).toBe(true);
  });
});

// --- Rule 5 --------------------------------------------------------------------------------

describe("read notifications are deleted after 30 days; unread ones are kept (rule 5)", () => {
  it("deletes read ones made more than 30 days ago, keeps newer read ones and every unread one, and tells their bells", async () => {
    const rep = await makeUser("rep");
    const { lead } = await makeLead(rep.id);
    const now = at("2027-06-01", 0, 0, 5);
    const day = 86_400_000;
    const make = (ageDays: number, read: boolean) =>
      db()
        .insert(notifications)
        .values({
          userId: rep.id,
          kind: "lead_assigned",
          leadId: lead.id,
          createdAt: new Date(now.getTime() - ageDays * day),
          readAt: read ? new Date(now.getTime() - (ageDays - 1) * day) : null,
        })
        .returning({ id: notifications.id });
    const [oldRead] = await make(31, true);
    const [oldUnread] = await make(90, false);
    const [newRead] = await make(29, true);
    const { result, notified } = await capture(() => runNotificationCleanupJob({ db: db(), now }));
    expect(notified).toContain(rep.id);
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    const left = (await rowsFor(rep.id)).map((r) => r.id).sort();
    expect(left).toEqual([oldUnread.id, newRead.id].sort());
    expect(left).not.toContain(oldRead.id);
    // A second run deletes nothing more of theirs.
    await runNotificationCleanupJob({ db: db(), now });
    expect(await rowsFor(rep.id)).toHaveLength(2);
  });
});

// --- The registry ----------------------------------------------------------------------------

describe("the four jobs on the in-app timer (Settings → Scheduled jobs)", () => {
  it("are in the registry with their schedules and leases, and show on the card", async () => {
    const names = SCHEDULED_JOBS.map((j) => j.name);
    expect(names).toEqual(expect.arrayContaining([LEAD_OVERDUE_JOB, STEP_DUE_JOB, OVERDUE_DIGEST_JOB, NOTIFICATION_CLEANUP_JOB]));
    const overdue = scheduledJob(LEAD_OVERDUE_JOB)!;
    // The next Eastern midnight, on a normal day and across the spring-forward night.
    expect(overdue.next(at("2027-01-11", 0, 0, 5)).toISOString()).toBe("2027-01-12T05:00:00.000Z");
    expect(overdue.next(at("2027-03-13", 18)).toISOString()).toBe("2027-03-14T05:00:00.000Z");
    expect(overdue.next(at("2027-03-14", 12)).toISOString()).toBe("2027-03-15T04:00:00.000Z");
    expect(nextEasternMidnight(at("2027-11-06", 23, 59)).toISOString()).toBe("2027-11-07T04:00:00.000Z");
    expect(scheduledJob(NOTIFICATION_CLEANUP_JOB)!.next(at("2027-01-11", 3)).toISOString()).toBe("2027-01-12T05:00:00.000Z");
    const step = scheduledJob(STEP_DUE_JOB)!;
    const from = new Date("2027-01-11T10:00:00Z");
    expect(step.next(from).getTime() - from.getTime()).toBe(STEP_DUE_INTERVAL_MS);
    // Interval plus one tick: a step's notification within a minute of its due time.
    expect(STEP_DUE_INTERVAL_MS + 10_000).toBeLessThanOrEqual(60_000);
    for (const name of [LEAD_OVERDUE_JOB, STEP_DUE_JOB, OVERDUE_DIGEST_JOB, NOTIFICATION_CLEANUP_JOB]) {
      const job = scheduledJob(name)!;
      expect(job.leaseMs).toBeGreaterThanOrEqual(5 * 60_000);
      expect(job.label.length).toBeGreaterThan(10);
    }
    const views = await loadJobViews(db(), SCHEDULED_JOBS);
    expect(views.map((v) => v.name)).toEqual(names);
  });

  it("Run now (admins only) runs each and records it", async () => {
    session.user = await makeUser("rep");
    await expect(runJobNow(STEP_DUE_JOB)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = await makeUser("admin", { role: "admin" });
    for (const name of [LEAD_OVERDUE_JOB, STEP_DUE_JOB, NOTIFICATION_CLEANUP_JOB]) {
      expect(await runJobNow(name)).toMatchObject({ ran: true, ok: true });
    }
    const views = await loadJobViews(db(), SCHEDULED_JOBS);
    expect(views.find((v) => v.name === STEP_DUE_JOB)).toMatchObject({ lastTrigger: "manual", lastError: null });
  });
});
