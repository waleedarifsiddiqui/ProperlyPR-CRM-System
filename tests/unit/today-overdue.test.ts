import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { leadTracks, organizations, tasks, users, type User } from "@/db/schema";
import { DEFAULT_TEST_NOW, now as clockNow, setTestNow } from "@/lib/clock";
import { trackStep, type TrackKind } from "@/lib/follow-up";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskView } from "@/lib/tasks";
import type { TodayTask } from "@/lib/task-summary";
import { isTodayOverdueView, overdueSummaryText, rowTaskIds, todayOverdueCounts, todayTaskQueue } from "@/lib/today-overdue";
import { arrangeTodayWork, todayRowsInOrder, type TodayWorkItem } from "@/lib/today-work";
import type { CurrentUser } from "@/server/auth";
import { changeLeadStatus } from "@/server/leads";
import { loadTodayTasks } from "@/server/task-summary";
import { completeTask } from "@/server/tasks";
import { setTestFault } from "@/server/test-faults";
import { loadTodayWork, overdueByOwner, todayOverdueFor } from "@/server/today-work";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Phase 8, section 1 (done rules docs/done/rep-workflow-fixes.md 1, checks
 * 1A-1D): Today's two overdue counts (follow-ups and tasks) against the real
 * loaders on a fresh in-memory database, at a fixed clock (the Working rules'
 * January 1, 2027, 11:50 AM ET, moved explicitly for the deadline checks),
 * plus the pure counting rule (src/lib/today-overdue.ts). The browser half is
 * tests/e2e/rep-workflow/today.spec.ts.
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

const NOW = new Date(DEFAULT_TEST_NOW); // Jan 1, 2027, 11:50 AM ET
const DEC_31_MIDNIGHT = new Date("2026-12-31T05:00:00.000Z"); // Dec 31, 2026, 12:00 AM ET
const at = (iso: string) => new Date(iso);

let n = 0;

async function makeUser(email: string, values: Partial<Pick<User, "name" | "role">> = {}): Promise<CurrentUser> {
  await db().insert(users).values({ email, name: values.name ?? null, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

async function makeLead(rep: CurrentUser | null, status: LeadStatus, values: { agreedTime?: Date } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Fictional Org ${++n}`, assignedRepId: rep?.id ?? null })
    .returning();
  const [lead] = await insertLeads(db(), {
    organizationId: org.id,
    assignedRepId: rep?.id ?? null,
    phone: `609555${String(1000 + n).padStart(4, "0")}`,
    workingEmail: `contact${n}@example.org`,
    status,
    agreedTime: values.agreedTime ?? null,
    ...leadSourceColumns("csv", "today-overdue.csv", null),
  }).returning();
  return lead;
}

/** A task a person added (a manual task). */
async function manualTask(lead: { id: string; organizationId: string }, owner: CurrentUser, dueAt: Date, type = "custom") {
  const [row] = await db()
    .insert(tasks)
    .values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: owner.id, createdById: owner.id, type, title: `Manual ${++n}`, dueAt })
    .returning();
  return row.id;
}

/** A running follow-up track with its open step at `step`, due `dueAt` (as the engine leaves it). */
async function stepTask(lead: { id: string; organizationId: string }, owner: CurrentUser, kind: TrackKind, step: number, dueAt: Date) {
  const def = trackStep(kind, null, step)!;
  const [track] = await db().insert(leadTracks).values({ leadId: lead.id, kind, dayOne: "2026-12-31", stepIndex: step, startedById: owner.id }).returning();
  const [row] = await db()
    .insert(tasks)
    .values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: owner.id, type: def.taskType, title: def.title, dueAt, trackId: track.id, trackStep: step })
    .returning();
  return row.id;
}

/** The page's two counts for a person, with the rows behind them (the same loaders and rule as Today). */
async function today(user: CurrentUser, now: Date, options: { everyone?: boolean } = {}) {
  const work = await loadTodayWork(db(), user, { now, everyone: options.everyone });
  const taskList = await loadTodayTasks(db(), user, { now, everyone: options.everyone });
  const rows = todayRowsInOrder(work);
  const queue = todayTaskQueue(taskList.tasks, rowTaskIds(rows), now);
  return {
    work,
    counts: todayOverdueCounts(work, queue),
    followUpRows: rows.filter((r) => r.overdue).map((r) => r.key).sort(),
    taskRows: queue.overdue.map((t) => t.task.id).sort(),
    rows,
    taskList,
  };
}

afterEach(() => {
  session.user = null;
});

beforeAll(() => {
  session.db = null;
});

describe("1B — scope and counts (loaders, fixed clock Jan 1, 2027, 11:50 AM ET)", () => {
  it("A sees 0 and 1; B sees their own 4 and 0; the admin's Everyone sees 4, 1, 1 callback and 2 meetings; Overview's overdue steps are 4", async () => {
    session.db = db();
    const repA = await makeUser("unit.rep.a@properlypr.com", { name: "Alex Rivera" });
    const repB = await makeUser("unit.rep.b@properlypr.com", { name: "Blair Chen" });
    const manager = await makeUser("unit.manager@properlypr.com", { name: "Morgan Lee", role: "admin" });

    const aLead = await makeLead(repA, "interested");
    const aTask = await manualTask(aLead, repA, DEC_31_MIDNIGHT);
    const cbLead = await makeLead(repB, "callback_requested", { agreedTime: at("2027-01-01T16:00:00Z") });
    const cbStep = await stepTask(cbLead, repB, "callback", 0, at("2027-01-01T16:00:00Z"));
    const missedMeeting = await makeLead(repB, "meeting_booked", { agreedTime: at("2027-01-01T15:30:00Z") });
    const emailLead = await makeLead(repB, "email_requested");
    const emailStep = await stepTask(emailLead, repB, "email", 0, at("2027-01-01T15:00:00Z"));
    const inviteLead = await makeLead(repB, "meeting_booked", { agreedTime: at("2027-01-01T20:00:00Z") });
    const inviteStep = await stepTask(inviteLead, repB, "meeting", 0, at("2027-01-01T16:15:00Z"));
    const laterLead = await makeLead(repB, "interested");
    const laterTasks: string[] = [];
    for (const d of ["2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"]) laterTasks.push(await manualTask(laterLead, repB, at(`${d}T15:00:00Z`)));

    const followUps = [`task:${cbStep}`, `meeting:${missedMeeting.id}`, `task:${emailStep}`, `task:${inviteStep}`].sort();

    const a = await today(repA, NOW);
    expect(a.counts).toEqual({ followUps: 0, tasks: 1 });
    expect(a.taskRows).toEqual([aTask]);
    expect(a.followUpRows).toEqual([]);
    // A rep asking for Everyone gets their own work (no leakage of B's leads or tasks).
    const aEveryone = await today(repA, NOW, { everyone: true });
    expect(aEveryone.work.scope).toBe("mine");
    expect(aEveryone.taskList.scope).toBe("mine");
    expect(aEveryone.rows.map((r) => r.lead.id)).not.toContain(cbLead.id);
    expect(aEveryone.taskList.tasks.map((t) => t.task.id).some((id) => laterTasks.includes(id))).toBe(false);

    const b = await today(repB, NOW);
    expect(b.counts).toEqual({ followUps: 4, tasks: 0 });
    expect(b.followUpRows).toEqual(followUps);
    expect(b.taskList.tasks.map((t) => t.task.id)).not.toContain(aTask);

    const team = await today(manager, NOW, { everyone: true });
    expect(team.counts).toEqual({ followUps: 4, tasks: 1 });
    expect(team.followUpRows).toEqual(followUps);
    expect(team.taskRows).toEqual([aTask]);
    expect(team.work.agreed).toEqual({ callbacks: 1, meetings: 2 });
    // The pending invite counts as overdue once: its step, not also its (upcoming, 3 PM) meeting.
    const inviteRows = team.rows.filter((r) => r.lead.id === inviteLead.id);
    expect(inviteRows.map((r) => [r.key, r.overdue])).toEqual(
      expect.arrayContaining([
        [`task:${inviteStep}`, true],
        [`meeting:${inviteLead.id}`, false],
      ]),
    );
    expect(inviteRows.filter((r) => r.overdue)).toHaveLength(1);
    // The later manual tasks are in the rest, not counted.
    expect(todayTaskQueue(team.taskList.tasks, rowTaskIds(team.rows), NOW).rest.later.map((t) => t.task.id).sort()).toEqual([...laterTasks].sort());

    // Overview's overdue steps (the same rule): 4 for the team, all B's.
    const overview = await overdueByOwner(db(), NOW);
    expect(overview.total).toBe(4);
    expect(overview.byOwner.get(repB.id)).toBe(4);
    expect(overview.byOwner.get(repA.id) ?? 0).toBe(0);

    // The sidebar badge: both counts, summed.
    expect(await todayOverdueFor(repA, NOW)).toEqual({ followUps: 0, tasks: 1, total: 1 });
    expect(await todayOverdueFor(repB, NOW)).toEqual({ followUps: 4, tasks: 0, total: 4 });
  });
});

describe("1C — time: one second before, at and after a deadline", () => {
  it("only after the deadline is late, for a callback and a manual task alike", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.c@properlypr.com");
    const cbLead = await makeLead(rep, "callback_requested", { agreedTime: at("2027-01-01T17:00:00Z") });
    const cbStep = await stepTask(cbLead, rep, "callback", 0, at("2027-01-01T17:00:00Z"));
    const taskLead = await makeLead(rep, "interested");
    const manual = await manualTask(taskLead, rep, at("2027-01-01T17:00:00Z"));

    expect((await today(rep, at("2027-01-01T16:59:59Z"))).counts).toEqual({ followUps: 0, tasks: 0 });
    expect((await today(rep, at("2027-01-01T17:00:00Z"))).counts).toEqual({ followUps: 0, tasks: 0 });
    const after = await today(rep, at("2027-01-01T17:00:01Z"));
    expect(after.counts).toEqual({ followUps: 1, tasks: 1 });
    expect(after.followUpRows).toEqual([`task:${cbStep}`]);
    expect(after.taskRows).toEqual([manual]);
    expect(after.work.sections.missed.map((r) => r.key)).toEqual([`task:${cbStep}`]);
  });

  it("across Eastern midnight (the device's zone plays no part): the sales day turns at 12:00 AM ET", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.d@properlypr.com");
    const cbLead = await makeLead(rep, "callback_requested", { agreedTime: at("2027-01-02T05:00:00Z") });
    const cbStep = await stepTask(cbLead, rep, "callback", 0, at("2027-01-02T05:00:00Z"));
    const manual = await manualTask(await makeLead(rep, "interested"), rep, at("2027-01-02T05:00:00Z"));

    const before = await today(rep, at("2027-01-02T04:59:59Z")); // 11:59:59 PM ET Jan 1 (9:59:59 AM Jan 2 in Karachi)
    expect(before.work.today).toBe("2027-01-01");
    expect(before.counts).toEqual({ followUps: 0, tasks: 0 });
    expect(before.rows.map((r) => r.key)).not.toContain(`task:${cbStep}`); // tomorrow's work
    const midnight = await today(rep, at("2027-01-02T05:00:00Z"));
    expect(midnight.work.today).toBe("2027-01-02");
    expect(midnight.counts).toEqual({ followUps: 0, tasks: 0 });
    expect(midnight.work.sections.upcoming.map((r) => r.key)).toEqual([`task:${cbStep}`]);
    const after = await today(rep, at("2027-01-02T05:00:01Z"));
    expect(after.counts).toEqual({ followUps: 1, tasks: 1 });
    expect(after.taskRows).toEqual([manual]);
  });

  it("refresh: a task completed in another session leaves the next load's rows and counts together; scope is unchanged", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.e@properlypr.com");
    const lead = await makeLead(rep, "interested");
    const first = await manualTask(lead, rep, DEC_31_MIDNIGHT);
    const second = await manualTask(lead, rep, at("2026-12-31T14:00:00Z"));
    const beforeLoad = await today(rep, NOW);
    expect(beforeLoad.counts).toEqual({ followUps: 0, tasks: 2 });
    // The other session: the same rep completes one.
    session.user = rep;
    await completeTask(first);
    const afterLoad = await today(rep, NOW);
    expect(afterLoad.counts).toEqual({ followUps: 0, tasks: 1 });
    expect(afterLoad.taskRows).toEqual([second]);
    expect(afterLoad.work.scope).toBe("mine");
    const [row] = await db().select({ status: tasks.status }).from(tasks).where(eq(tasks.id, first));
    expect(row.status).toBe("done");
  });

  it("a failed read fails the load (Today shows its error and Try again, never a zero count)", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.fault@properlypr.com");
    vi.stubEnv("E2E_TEST_ROUTES", "1");
    try {
      setTestFault("today-work", true);
      await expect(loadTodayWork(db(), rep, { now: NOW })).rejects.toThrow("Test fault: today-work");
      await expect(todayOverdueFor(rep, NOW)).rejects.toThrow();
    } finally {
      setTestFault("today-work", false);
      vi.unstubAllEnvs();
    }
    // Off again (and never on without the test routes): the load works.
    setTestFault("today-work", true);
    await expect(loadTodayWork(db(), rep, { now: NOW })).resolves.toMatchObject({ overdue: 0 });
  });
});

describe("1D — counting rules", () => {
  it("a follow-up that is both a task and a sales row counts once; an unrelated manual task on the same lead counts too; closing the sales step leaves the manual task", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.f@properlypr.com");
    const lead = await makeLead(rep, "callback_requested", { agreedTime: at("2027-01-01T16:00:00Z") });
    const step = await stepTask(lead, rep, "callback", 0, at("2027-01-01T16:00:00Z"));
    const manual = await manualTask(lead, rep, DEC_31_MIDNIGHT);

    const before = await today(rep, NOW);
    // The step is in both projections (Today's rows and the open tasks), the manual task only in the tasks.
    expect(before.rows.map((r) => r.taskId)).toContain(step);
    expect(before.taskList.tasks.map((t) => t.task.id).sort()).toEqual([step, manual].sort());
    expect(before.counts).toEqual({ followUps: 1, tasks: 1 });
    expect(before.followUpRows).toEqual([`task:${step}`]);
    expect(before.taskRows).toEqual([manual]);

    // Close only the sales step: Not interested ends the callback's track (a 90-day nurture check-in starts).
    session.user = rep;
    await changeLeadStatus(lead.id, "not_interested");
    const after = await today(rep, NOW);
    expect(after.counts).toEqual({ followUps: 0, tasks: 1 });
    expect(after.taskRows).toEqual([manual]);
    const rows = await db().select({ id: tasks.id, status: tasks.status }).from(tasks).where(eq(tasks.leadId, lead.id));
    expect(rows.find((r) => r.id === manual)?.status).toBe("open");
    expect(rows.find((r) => r.id === step)?.status).not.toBe("open");
  });

  it("two independent manual tasks on one lead count twice; one task listed twice renders and counts once", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.twice@properlypr.com");
    const lead = await makeLead(rep, "interested");
    const one = await manualTask(lead, rep, DEC_31_MIDNIGHT);
    const two = await manualTask(lead, rep, at("2026-12-31T15:00:00Z"));
    const loaded = await today(rep, NOW);
    expect(loaded.counts.tasks).toBe(2);
    expect(loaded.taskRows).toEqual([one, two].sort());
    const doubled = [...loaded.taskList.tasks, ...loaded.taskList.tasks];
    expect(todayTaskQueue(doubled, new Set(), NOW).overdue.map((t) => t.task.id).sort()).toEqual([one, two].sort());
  });

  it("a list larger than one page: every overdue task is loaded and counted past the page's limit; the rows' limit is reported", async () => {
    session.db = db();
    const rep = await makeUser("unit.rep.g@properlypr.com");
    const lead = await makeLead(rep, "interested");
    const overdue: string[] = [];
    for (let i = 0; i < 7; i++) overdue.push(await manualTask(lead, rep, new Date(DEC_31_MIDNIGHT.getTime() + i * 60_000)));
    for (const d of ["2027-01-03", "2027-01-04", "2027-01-05"]) await manualTask(lead, rep, at(`${d}T15:00:00Z`));

    const small = await loadTodayTasks(db(), rep, { now: NOW, limit: 2 });
    const queue = todayTaskQueue(small.tasks, new Set(), NOW);
    expect(queue.overdue.map((t) => t.task.id).sort()).toEqual([...overdue].sort());
    expect(queue.rest.later).toHaveLength(2);
    expect(small.truncated).toBe(true);
    expect(small.dueTruncated).toBe(false);
    // The sidebar badge's lighter read: exactly the overdue tasks, nothing later.
    const badge = await loadTodayTasks(db(), rep, { now: NOW, overdueOnly: true });
    expect(badge.tasks.map((t) => t.task.id).sort()).toEqual([...overdue].sort());
    expect((await todayOverdueFor(rep, NOW)).tasks).toBe(7);
    const capped = await loadTodayTasks(db(), rep, { now: NOW, limit: 2, dueLimit: 5 });
    expect(capped.dueTruncated).toBe(true);

    // Today's sales rows: a section past its row limit says so.
    const many = await makeUser("unit.rep.h@properlypr.com");
    for (let i = 0; i < 3; i++) {
      const l = await makeLead(many, "callback_requested", { agreedTime: at("2027-01-01T14:00:00Z") });
      await stepTask(l, many, "callback", 0, new Date(Date.parse("2027-01-01T14:00:00Z") + i * 60_000));
    }
    const capWork = await loadTodayWork(db(), many, { now: NOW, rowLimit: 2 });
    expect(capWork.truncated).toBe(true);
    // Exactly at the limit, nothing was left out: no note.
    expect((await loadTodayWork(db(), many, { now: NOW, rowLimit: 3 })).truncated).toBe(false);
    const full = await loadTodayWork(db(), many, { now: NOW });
    expect(full.truncated).toBe(false);
    expect(full.overdue).toBe(3);
  });
});

// --- Pure: the counting rule and the words ------------------------------------------

function task(id: string, dueAt: string, extra: Partial<TaskView> = {}): TodayTask {
  return {
    task: {
      id,
      leadId: "lead-1",
      type: "custom",
      title: `Task ${id}`,
      note: null,
      dueAt,
      status: "open",
      ownerId: "u1",
      ownerName: "Alex",
      createdByName: "Alex",
      createdAt: "2026-12-01T00:00:00.000Z",
      completedAt: null,
      completedByName: null,
      cancelledAt: null,
      cancelReason: null,
      canManage: true,
      followUp: false,
      step: null,
      ...extra,
    },
    lead: {
      id: "lead-1",
      organizationId: "org-1",
      organizationName: "Fictional Org",
      personName: null,
      phone: null,
      workingEmail: null,
      emailAllowed: "unknown",
      doNotEmail: false,
      doNotCall: false,
      outreachBlock: null,
      mailingAddress: null,
      assignedRepId: "u1",
      inTrash: false,
      canOpen: true,
    },
  };
}

describe("the counting rule (pure)", () => {
  it("'Nothing overdue' only when both counts are zero; otherwise both, labelled", () => {
    expect(overdueSummaryText({ followUps: 0, tasks: 0 })).toBe("Nothing overdue");
    expect(overdueSummaryText({ followUps: 0, tasks: 1 })).toBe("0 overdue follow-ups · 1 overdue task");
    expect(overdueSummaryText({ followUps: 4, tasks: 0 })).toBe("4 overdue follow-ups · 0 overdue tasks");
    expect(overdueSummaryText({ followUps: 1, tasks: 2 })).toBe("1 overdue follow-up · 2 overdue tasks");
    expect(isTodayOverdueView("follow-ups")).toBe(true);
    expect(isTodayOverdueView("tasks")).toBe(true);
    expect(isTodayOverdueView("all")).toBe(false);
  });

  it("a deadline: late only strictly after it (one second before, at, after)", () => {
    const due = "2027-01-01T17:00:00.000Z";
    const items = [task("t1", due)];
    expect(todayTaskQueue(items, new Set(), at("2027-01-01T16:59:59Z")).overdue).toHaveLength(0);
    expect(todayTaskQueue(items, new Set(), at("2027-01-01T17:00:00Z")).overdue).toHaveLength(0);
    expect(todayTaskQueue(items, new Set(), at("2027-01-01T17:00:01Z")).overdue).toHaveLength(1);
    const callback: TodayWorkItem = {
      kind: "callback",
      taskId: "s1",
      owed: "Callback",
      dueAt: due,
      appointmentAt: null,
      invite: false,
      blocker: null,
      followUp: true,
      emailStep: null,
      ownerId: "u1",
      ownerName: "Alex",
      lead: {} as TodayWorkItem["lead"],
    };
    expect(arrangeTodayWork([callback], at("2027-01-01T17:00:00Z")).overdue).toBe(0);
    expect(arrangeTodayWork([callback], at("2027-01-01T17:00:01Z")).overdue).toBe(1);
  });

  it("leaves out a task a sales row shows (by id), keeps a paused step out of the overdue ones", () => {
    const items = [task("row-step", "2026-12-31T05:00:00.000Z"), task("manual", "2026-12-31T05:00:00.000Z"), task("paused", "2026-12-31T05:00:00.000Z", { paused: { by: "The lead" } as TaskView["paused"] })];
    const queue = todayTaskQueue(items, new Set(["row-step"]), NOW);
    expect(queue.overdue.map((t) => t.task.id)).toEqual(["manual"]);
    expect(queue.rest.paused.map((t) => t.task.id)).toEqual(["paused"]);
    expect(todayOverdueCounts({ overdue: 3 }, queue)).toEqual({ followUps: 3, tasks: 1 });
  });
});

describe("the test clock (src/lib/clock.ts)", () => {
  afterEach(() => {
    setTestNow(null);
    vi.unstubAllEnvs();
  });

  it("freezes now() only where the test routes are on; otherwise it is the real time", () => {
    expect(setTestNow(NOW)).toBe(false);
    expect(Math.abs(clockNow().getTime() - Date.now())).toBeLessThan(1000);
    vi.stubEnv("E2E_TEST_ROUTES", "1");
    expect(setTestNow(NOW)).toBe(true);
    expect(clockNow().toISOString()).toBe("2027-01-01T16:50:00.000Z");
    setTestNow(null);
    expect(Math.abs(clockNow().getTime() - Date.now())).toBeLessThan(1000);
  });
});
