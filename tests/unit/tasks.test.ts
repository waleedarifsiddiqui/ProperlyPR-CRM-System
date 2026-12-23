import { and, asc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, tasks, users, type User } from "@/db/schema";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import {
  defaultDueValue,
  describeTaskForTimeline,
  DO_NOT_CALL_TASK_MESSAGE,
  formatPkt,
  isTaskDueToday,
  isTaskOverdue,
  newTaskValues,
  OUTREACH_TASK_TYPES,
  parsePktInput,
  parseTaskInput,
  pktInputValue,
  quickDueValue,
  taskFormValues,
  taskInputFromValues,
  taskOutreachBlock,
  tasksCancelledByDoNotCall,
  type TaskInput,
  type TaskStatus,
  type TaskType,
} from "@/lib/tasks";
import { easternInstant, KARACHI, zoneInstant, zoneOffsetMinutes } from "@/lib/time";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { decodeEnvelope, encodeEnvelope, toEnvelope } from "@/server/events-postgres";
import { importOrganizations } from "@/server/imports";
import { addLeadNote, changeLeadStatus, getLead, markLeadDoNotCall } from "@/server/leads";
import { completeTask, createTask, deleteTask, listLeadTasks, reopenTask, updateTask } from "@/server/tasks";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Tasks and reminders, unit 3.1a (done rules docs/done/tasks.md 1, 2's
 * timeline half, 3, 4 and 7): the pure helpers in src/lib/tasks.ts, then the
 * server functions in src/server/tasks.ts against a real in-memory database.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", () => ({
  requireUser: vi.fn(async () => {
    if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
    return session.user;
  }),
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

// --- Pure helpers ------------------------------------------------------------------

describe("Pakistan time (rule 7)", () => {
  it("the generalised wall-clock helper gives Karachi (UTC+5) and still gives Eastern", () => {
    expect(zoneInstant(KARACHI, "2026-12-24", 11, 0).toISOString()).toBe("2026-12-24T06:00:00.000Z");
    expect(zoneOffsetMinutes(new Date("2026-07-01T00:00:00Z"), KARACHI)).toBe(300);
    expect(easternInstant("2026-12-19", 9, 30).toISOString()).toBe("2026-12-19T14:30:00.000Z");
    expect(easternInstant("2026-07-01", 9, 30).toISOString()).toBe("2026-07-01T13:30:00.000Z");
    expect(zoneInstant("America/New_York", "2026-03-08", 3, 0).toISOString()).toBe("2026-03-08T07:00:00.000Z");
  });

  it("reads a PKT input across a date boundary: 3 AM PKT on the 24th is the 23rd in UTC", () => {
    expect(parsePktInput("2026-12-24T03:00")?.toISOString()).toBe("2026-12-23T22:00:00.000Z");
    expect(parsePktInput("2027-01-01T00:30")?.toISOString()).toBe("2026-12-31T19:30:00.000Z");
    expect(pktInputValue("2026-12-23T22:00:00.000Z")).toBe("2026-12-24T03:00");
    expect(parsePktInput("2026-02-30T10:00")).toBeNull();
    expect(parsePktInput("2026-12-24T24:00")).toBeNull();
    expect(parsePktInput("tomorrow")).toBeNull();
  });

  it("shows a due time PKT first and names the task on the timeline in PKT", () => {
    expect(formatPkt("2026-12-24T06:00:00.000Z")).toBe("Dec 24, 2026, 11:00 AM PKT");
    expect(describeTaskForTimeline({ title: "Call back", dueAt: "2026-12-24T06:00:00.000Z" })).toBe(
      "Call back (due Dec 24, 2026 at 11:00 AM PKT)",
    );
  });

  it("the defaults and quick choices are Karachi times", () => {
    // 11:30 PM PKT on Dec 23 (18:30 UTC): "tomorrow" is Karachi's tomorrow, the 24th.
    const now = new Date("2026-12-23T18:30:00.000Z");
    expect(defaultDueValue(now)).toBe("2026-12-24T10:00");
    expect(quickDueValue("tomorrow_10", now)).toBe("2026-12-24T10:00");
    expect(quickDueValue("in_1_hour", now)).toBe("2026-12-24T00:30");
    expect(quickDueValue("in_3_days", now)).toBe("2026-12-26T10:00");
    expect(quickDueValue("next_week", now)).toBe("2026-12-30T10:00");
    // 00:30 PKT on the 24th (19:30 UTC on the 23rd): tomorrow is the 25th.
    expect(defaultDueValue(new Date("2026-12-23T19:30:00.000Z"))).toBe("2026-12-25T10:00");
    expect(newTaskValues(now)).toMatchObject({ type: "call_back", due: "2026-12-24T10:00" });
    expect(newTaskValues(now, { doNotCall: true }).type).toBe("custom");
  });
});

describe("overdue and due today (shared with 3.1b)", () => {
  const now = new Date("2026-12-23T19:30:00.000Z"); // 00:30 PKT, Dec 24
  it("overdue is an instant comparison, only for open tasks", () => {
    expect(isTaskOverdue({ status: "open", dueAt: "2026-12-23T19:29:00.000Z" }, now)).toBe(true);
    expect(isTaskOverdue({ status: "open", dueAt: "2026-12-23T19:31:00.000Z" }, now)).toBe(false);
    expect(isTaskOverdue({ status: "done", dueAt: "2026-12-01T00:00:00.000Z" }, now)).toBe(false);
    expect(isTaskOverdue({ status: "cancelled", dueAt: "2026-12-01T00:00:00.000Z" }, now)).toBe(false);
  });
  it("due today is the Karachi calendar day, not UTC's or Eastern's", () => {
    // 23:00 PKT on the 23rd: yesterday in Karachi, though the same UTC day.
    expect(isTaskDueToday({ status: "open", dueAt: "2026-12-23T18:00:00.000Z" }, now)).toBe(false);
    // 23:00 PKT on the 24th.
    expect(isTaskDueToday({ status: "open", dueAt: "2026-12-24T18:00:00.000Z" }, now)).toBe(true);
    expect(isTaskDueToday({ status: "open", dueAt: "2026-12-24T19:00:00.000Z" }, now)).toBe(false);
    // Only open tasks are due.
    expect(isTaskDueToday({ status: "done", dueAt: "2026-12-24T18:00:00.000Z" }, now)).toBe(false);
    expect(isTaskDueToday({ status: "cancelled", dueAt: "2026-12-24T18:00:00.000Z" }, now)).toBe(false);
  });
});

describe("reading the form", () => {
  it("needs a type and a PKT due time; a custom task needs a title; other types use their label", () => {
    expect(parseTaskInput({ type: "call_back", due: "2026-12-24T11:00" })).toMatchObject({
      ok: true,
      task: { type: "call_back", title: "Call back", note: null },
    });
    expect(parseTaskInput({ type: "send_info", title: "ignored", due: "2026-12-24T11:00", note: "  the brochure " })).toMatchObject({
      ok: true,
      task: { title: "Send info", note: "the brochure" },
    });
    expect(parseTaskInput({ type: "custom", due: "2026-12-24T11:00" })).toMatchObject({ ok: false, field: "title" });
    expect(parseTaskInput({ type: "custom", title: "Check the grant", due: "2026-12-24T11:00" })).toMatchObject({
      ok: true,
      task: { title: "Check the grant" },
    });
    expect(parseTaskInput({ type: "visit", due: "2026-12-24T11:00" })).toMatchObject({ ok: false, field: "type" });
    expect(parseTaskInput({ type: "call_back", due: "" })).toMatchObject({ ok: false, field: "due" });
    expect(parseTaskInput({ type: "call_back", due: "2026-13-01T11:00" })).toMatchObject({ ok: false, field: "due" });
    expect(parseTaskInput({ type: "call_back", due: "2026-12-24T11:00", ownerId: "nope" })).toMatchObject({ ok: false, field: "owner" });
    expect(parseTaskInput({ type: "call_back", due: "2026-12-24T11:00", note: "x".repeat(1001) })).toMatchObject({ ok: false, field: "note" });
  });

  it("form values round-trip through the input", () => {
    const values = taskFormValues({ type: "follow_up", title: "Follow up", dueAt: "2026-12-24T06:00:00.000Z", note: null, ownerId: null });
    expect(values).toEqual({ type: "follow_up", title: "", due: "2026-12-24T11:00", note: "", ownerId: "" });
    expect(taskInputFromValues(values)).toEqual({ type: "follow_up", title: "", note: "", due: "2026-12-24T11:00" });
  });
});

describe("do not call (rule 4)", () => {
  it("cancels open call back, send info and follow up tasks; never custom, done or cancelled ones", () => {
    const list: { id: string; status: TaskStatus; type: TaskType }[] = [
      { id: "a", status: "open", type: "call_back" },
      { id: "b", status: "open", type: "send_info" },
      { id: "c", status: "open", type: "follow_up" },
      { id: "d", status: "open", type: "custom" },
      { id: "e", status: "done", type: "call_back" },
      { id: "f", status: "cancelled", type: "follow_up" },
    ];
    expect(tasksCancelledByDoNotCall(list).map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect([...OUTREACH_TASK_TYPES]).toEqual(["call_back", "send_info", "follow_up"]);
  });

  it("says why a task's Call and Email are gone, in the outreach guard's words", () => {
    expect(taskOutreachBlock({ outreachBlock: null })).toBeNull();
    expect(taskOutreachBlock({ outreachBlock: "do_not_call" })).toBe("Do not call: no call or email from this task.");
    expect(taskOutreachBlock({ outreachBlock: null, doNotCall: true })).toBe("Do not call: no call or email from this task.");
    expect(taskOutreachBlock({ outreachBlock: "dnc_phone_review" })).toMatch(/^Outreach paused/);
    expect(taskOutreachBlock({ outreachBlock: null, inTrash: true })).toBe("In Trash: no call or email from this task.");
  });
});

// --- Server ------------------------------------------------------------------------

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeUser(email: string, values: Partial<Pick<User, "name" | "role" | "status">> = {}) {
  await db()
    .insert(users)
    .values({ email, name: values.name ?? null, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

/** One organization with one lead, for `repId` (null: unassigned). */
async function makeLead(repId: string | null, values: Partial<typeof leads.$inferInsert> = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Task test ${++n}`, assignedRepId: repId, mailingAddress: "500 Main St, Houston, TX 77002" })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({ organizationId: org.id, assignedRepId: repId, phone: `713555${String(1000 + n).padStart(4, "0")}`, status: "interested", ...values })
    .returning();
  return lead;
}

const DUE = "2026-12-24T11:00";
const callBack = (extra: Partial<TaskInput> = {}): TaskInput => ({ type: "call_back", due: DUE, ...extra });

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}
async function historyOf(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(asc(leadStatusHistory.createdAt));
}
async function tasksOf(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.dueAt));
}

function captureEvents(): { events: WorkspaceEvent[]; stop: () => void } {
  const events: WorkspaceEvent[] = [];
  const stop = subscribeToEvents((e) => events.push(e));
  return { events, stop };
}

beforeAll(async () => {
  session.db = db();
  admin = await makeUser("waleed@properlypr.com", { name: "Waleed", role: "admin" });
  sehar = await makeUser("sehar@properlypr.com", { name: "Sehar" });
  eman = await makeUser("eman@properlypr.com", { name: "Eman" });
});

beforeEach(() => {
  session.db = db();
  session.user = admin;
});

describe("who sees and changes tasks (rule 1)", () => {
  it("needs a signed-in person", async () => {
    session.user = null;
    const lead = await makeLead(sehar.id);
    await expect(createTask(lead.id, callBack())).rejects.toThrow("NEXT_REDIRECT");
    await expect(listLeadTasks(lead.id)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("a rep adds a task on their own lead, owned by them; an admin sees it; another rep can't see the lead at all", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    const task = await createTask(lead.id, callBack({ note: "After lunch" }));
    expect(task).toMatchObject({ type: "call_back", title: "Call back", ownerId: sehar.id, ownerName: "Sehar", status: "open", canManage: true });
    expect(task.dueAt).toBe("2026-12-24T06:00:00.000Z");
    session.user = admin;
    expect((await listLeadTasks(lead.id)).map((t) => [t.id, t.canManage])).toEqual([[task.id, true]]);
    expect((await getLead(lead.id)).tasks.map((t) => t.id)).toEqual([task.id]);
    session.user = eman;
    await expect(listLeadTasks(lead.id)).rejects.toThrow(NotFoundError);
    await expect(completeTask(task.id)).rejects.toThrow(NotFoundError);
    await expect(createTask(lead.id, callBack())).rejects.toThrow(NotFoundError);
  });

  it("on an unassigned lead another rep sees the task but can't complete, edit or delete it; an admin can", async () => {
    const lead = await makeLead(null);
    session.user = sehar;
    const task = await createTask(lead.id, callBack());
    session.user = eman;
    const seen = await listLeadTasks(lead.id);
    expect(seen.map((t) => [t.id, t.canManage])).toEqual([[task.id, false]]);
    expect((await getLead(lead.id)).canAddTask).toBe(true);
    await expect(completeTask(task.id)).rejects.toThrow(ForbiddenError);
    await expect(updateTask(task.id, callBack({ due: "2026-12-25T11:00" }))).rejects.toThrow(ForbiddenError);
    await expect(deleteTask(task.id)).rejects.toThrow(ForbiddenError);
    expect((await tasksOf(lead.id))[0]).toMatchObject({ status: "open", dueAt: new Date("2026-12-24T06:00:00.000Z") });
    session.user = admin;
    expect((await completeTask(task.id)).status).toBe("done");
  });

  it("only an admin gives a task to someone else, and only to an approved person who can see the lead", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    await expect(createTask(lead.id, callBack({ ownerId: admin.id }))).rejects.toThrow(ForbiddenError);
    session.user = admin;
    const given = await createTask(lead.id, callBack({ ownerId: sehar.id }));
    expect(given).toMatchObject({ ownerId: sehar.id, createdByName: "Waleed" });
    await expect(createTask(lead.id, callBack({ ownerId: eman.id }))).rejects.toThrow(InvalidInputError);
    const choices = (await getLead(lead.id)).taskOwnerChoices;
    expect(choices.map((c) => c.id).sort()).toEqual([admin.id, sehar.id].sort());
    expect(choices[0]).toMatchObject({ id: admin.id, you: true });
    session.user = sehar;
    expect((await getLead(lead.id)).taskOwnerChoices).toEqual([]);
    // The owner edits it; giving it away is still an admin's.
    await expect(updateTask(given.id, callBack({ ownerId: eman.id }))).rejects.toThrow(ForbiddenError);
    const edited = await updateTask(given.id, { type: "follow_up", due: "2026-12-26T09:15", note: "Ask about the board" });
    expect(edited).toMatchObject({ type: "follow_up", title: "Follow up", note: "Ask about the board", dueAt: "2026-12-26T04:15:00.000Z" });
    const row = (await historyOf(lead.id)).at(-1)!;
    expect(row).toMatchObject({ kind: "task_edited", changedById: sehar.id });
    expect(row.note).toBe(
      "Follow up (due Dec 26, 2026 at 9:15 AM PKT)\nWas: Call back (due Dec 24, 2026 at 11:00 AM PKT)\nAsk about the board",
    );
  });

  it("the owner keeps their task when the lead goes to another rep; that rep can't act on it", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    const task = await createTask(lead.id, callBack());
    await db().update(leads).set({ assignedRepId: eman.id }).where(eq(leads.id, lead.id));
    await db().update(organizations).set({ assignedRepId: eman.id }).where(eq(organizations.id, lead.organizationId));
    session.user = eman;
    expect((await listLeadTasks(lead.id)).map((t) => [t.id, t.canManage])).toEqual([[task.id, false]]);
    await expect(completeTask(task.id)).rejects.toThrow(ForbiddenError);
    session.user = sehar;
    await expect(listLeadTasks(lead.id)).rejects.toThrow(NotFoundError);
    expect(await updateTask(task.id, callBack({ due: "2026-12-26T11:00" }))).toMatchObject({ status: "open" });
    expect(await completeTask(task.id)).toMatchObject({ status: "done", completedByName: "Sehar" });
    await expect(deleteTask(task.id)).resolves.toMatchObject({ id: task.id });
  });

  it("on a lead in Trash the owner or an admin may complete or delete a task; nothing else", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    const first = await createTask(lead.id, callBack());
    const second = await createTask(lead.id, callBack({ due: "2026-12-25T11:00" }));
    const third = await createTask(lead.id, callBack({ due: "2026-12-26T11:00" }));
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, lead.id));
    await expect(createTask(lead.id, callBack())).rejects.toThrow(NotFoundError);
    await expect(updateTask(first.id, callBack({ due: "2026-12-27T11:00" }))).rejects.toThrow(NotFoundError);
    session.user = eman;
    await expect(completeTask(first.id)).rejects.toThrow(NotFoundError);
    session.user = sehar;
    expect(await completeTask(first.id)).toMatchObject({ status: "done" });
    await expect(reopenTask(first.id)).rejects.toThrow(NotFoundError);
    await expect(deleteTask(second.id)).resolves.toMatchObject({ id: second.id });
    session.user = admin;
    expect(await completeTask(third.id)).toMatchObject({ status: "done", completedByName: "Waleed" });
    expect((await tasksOf(lead.id)).map((t) => t.id).sort()).toEqual([first.id, third.id].sort());
  });

  it("a task whose owner was removed stays ownerless on an edit unless an admin gives it to someone", async () => {
    const lead = await makeLead(null);
    const [orphan] = await db()
      .insert(tasks)
      .values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: null, type: "send_info", title: "Send info", dueAt: new Date("2026-12-24T06:00:00Z") })
      .returning();
    session.user = admin;
    await updateTask(orphan.id, { type: "send_info", due: "2026-12-25T11:00" });
    expect((await tasksOf(lead.id))[0]).toMatchObject({ ownerId: null });
    await updateTask(orphan.id, { type: "send_info", due: "2026-12-25T11:00", ownerId: admin.id });
    expect((await tasksOf(lead.id))[0]).toMatchObject({ ownerId: admin.id });
  });

  it("a lead with more tasks than the list shows keeps every open one in it", async () => {
    const lead = await makeLead(null);
    const old = new Date("2026-01-01T00:00:00Z");
    await db()
      .insert(tasks)
      .values(
        Array.from({ length: 205 }, (_, i) => ({
          leadId: lead.id,
          organizationId: lead.organizationId,
          ownerId: admin.id,
          type: "custom" as const,
          title: `Old ${i}`,
          dueAt: old,
          status: "done" as const,
          completedAt: old,
          completedById: admin.id,
        })),
      );
    await db()
      .insert(tasks)
      .values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: admin.id, type: "call_back", title: "Call back", dueAt: new Date("2027-06-01T05:00:00Z") });
    const listed = await listLeadTasks(lead.id);
    expect(listed[0]).toMatchObject({ title: "Call back", status: "open" });
    expect(listed.filter((t) => t.status === "open")).toHaveLength(1);
  });
});

describe("the timeline (rule 2's second half)", () => {
  it("completing writes a row naming who completed it and when; adding, reopening and deleting write theirs", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    const task = await createTask(lead.id, callBack());
    const before = Date.now();
    const done = await completeTask(task.id);
    expect(done).toMatchObject({ status: "done", completedByName: "Sehar" });
    expect(new Date(done.completedAt!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    const rows = await historyOf(lead.id);
    expect(rows.map((r) => r.kind)).toEqual(["task_created", "task_completed"]);
    expect(rows[1]).toMatchObject({ changedById: sehar.id, note: "Call back (due Dec 24, 2026 at 11:00 AM PKT)" });
    const timeline = (await getLead(lead.id)).timeline;
    expect(timeline[0]).toMatchObject({ kind: "task_completed", actorName: "Sehar" });
    expect(new Date(timeline[0].at).getTime()).toBeGreaterThanOrEqual(before - 1000);

    await expect(completeTask(task.id)).rejects.toThrow(ConflictError);
    expect((await reopenTask(task.id)).status).toBe("open");
    expect((await historyOf(lead.id)).at(-1)!.note).toBe("Reopened: Call back (due Dec 24, 2026 at 11:00 AM PKT)");
    await deleteTask(task.id);
    expect(await tasksOf(lead.id)).toEqual([]);
    expect((await historyOf(lead.id)).at(-1)).toMatchObject({ kind: "task_deleted", note: "Call back (due Dec 24, 2026 at 11:00 AM PKT)" });
  });
});

describe("nothing on the lead changes (rule 3)", () => {
  it("adding, editing, completing and deleting a task leave the status, rep, do not call, version and updatedAt alone", async () => {
    const lead = await makeLead(sehar.id);
    const before = await leadRow(lead.id);
    session.user = sehar;
    const task = await createTask(lead.id, callBack());
    await updateTask(task.id, callBack({ due: "2026-12-27T10:00" }));
    await completeTask(task.id);
    await reopenTask(task.id);
    await deleteTask(task.id);
    const after = await leadRow(lead.id);
    expect(after).toMatchObject({
      status: before.status,
      assignedRepId: before.assignedRepId,
      doNotCall: before.doNotCall,
      version: before.version,
    });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("a note with 'Also add a task' saves both in one request; the lead changes only as the note alone would", async () => {
    const lead = await makeLead(sehar.id);
    const before = await leadRow(lead.id);
    session.user = sehar;
    const { events, stop } = captureEvents();
    try {
      await addLeadNote(lead.id, "Asked us to call after the holidays", callBack());
    } finally {
      stop();
    }
    const after = await leadRow(lead.id);
    expect(after).toMatchObject({ status: before.status, assignedRepId: before.assignedRepId, doNotCall: false, version: before.version + 1 });
    expect((await tasksOf(lead.id)).map((t) => [t.type, t.ownerId])).toEqual([["call_back", sehar.id]]);
    const rows = await historyOf(lead.id);
    expect(rows.map((r) => r.kind)).toEqual(["note", "task_created"]);
    expect((await getLead(lead.id)).timeline.map((e) => e.kind).slice(0, 2)).toEqual(["task_created", "note"]);
    expect(events.map((e) => e.type)).toEqual(["lead.changed", "task.changed"]);
  });

  it("a task that is refused refuses the note or status change with it: nothing is saved", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    await expect(addLeadNote(lead.id, "A note", { type: "custom", due: DUE })).rejects.toThrow(InvalidInputError);
    await expect(changeLeadStatus(lead.id, "voicemail", "x", { type: "call_back", due: "not a time" })).rejects.toThrow(InvalidInputError);
    // Refused inside the transaction (do not call takes no call back): the status change rolls back too.
    await expect(changeLeadStatus(lead.id, "do_not_call", "Stop", callBack())).rejects.toThrow(DO_NOT_CALL_TASK_MESSAGE);
    expect(await historyOf(lead.id)).toEqual([]);
    expect(await leadRow(lead.id)).toMatchObject({ status: "interested", doNotCall: false, version: 1 });
  });

  it("a status change with a task saves both; the status is the change's, the task changes nothing more", async () => {
    const lead = await makeLead(null);
    session.user = sehar;
    const changed = await changeLeadStatus(lead.id, "requested_more_info", "Wants a call next week", callBack({ type: "follow_up" }));
    expect(changed).toMatchObject({ status: "requested_more_info", assignedRepId: null, doNotCall: false, version: 2 });
    expect((await tasksOf(lead.id)).map((t) => t.type)).toEqual(["follow_up"]);
  });
});

describe("do not call cancels open outreach tasks (rule 4)", () => {
  async function leadWithTasks(repId: string | null) {
    const lead = await makeLead(repId);
    session.user = admin;
    const a = await createTask(lead.id, callBack());
    const b = await createTask(lead.id, { type: "send_info", due: "2026-12-25T10:00" });
    const custom = await createTask(lead.id, { type: "custom", title: "Update the spreadsheet", due: "2026-12-26T10:00" });
    const done = await createTask(lead.id, { type: "follow_up", due: "2026-12-20T10:00" });
    await completeTask(done.id);
    return { lead, ids: { a: a.id, b: b.id, custom: custom.id, done: done.id } };
  }

  it("through a status change: two cancelled, one timeline row, custom and done tasks untouched", async () => {
    const { lead, ids } = await leadWithTasks(sehar.id);
    session.user = sehar;
    const { events, stop } = captureEvents();
    try {
      await changeLeadStatus(lead.id, "do_not_call", "Asked not to be called");
    } finally {
      stop();
    }
    const byId = new Map((await tasksOf(lead.id)).map((t) => [t.id, t]));
    expect(byId.get(ids.a)).toMatchObject({ status: "cancelled", cancelReason: "do_not_call" });
    expect(byId.get(ids.b)).toMatchObject({ status: "cancelled", cancelReason: "do_not_call" });
    expect(byId.get(ids.custom)).toMatchObject({ status: "open", cancelReason: null });
    expect(byId.get(ids.done)).toMatchObject({ status: "done" });
    const cancelRows = (await historyOf(lead.id)).filter((r) => r.kind === "task_cancelled");
    expect(cancelRows).toHaveLength(1);
    expect(cancelRows[0]).toMatchObject({ changedById: sehar.id, source: "manual" });
    expect(cancelRows[0].note).toBe(
      "Cancelled 2 open tasks: the lead is do not call\nCall back (due Dec 24, 2026 at 11:00 AM PKT)\nSend info (due Dec 25, 2026 at 10:00 AM PKT)",
    );
    // Shown on top of the change that caused it.
    expect((await getLead(lead.id)).timeline[0].kind).toBe("task_cancelled");
    const taskEvent = events.find((e) => e.type === "task.changed");
    expect(taskEvent).toMatchObject({ leadId: lead.id, ownerIds: [admin.id] });

    // Afterwards: no new outreach task, a custom one still; completing or deleting still allowed.
    await expect(createTask(lead.id, callBack())).rejects.toThrow(DO_NOT_CALL_TASK_MESSAGE);
    expect((await createTask(lead.id, { type: "custom", title: "Note the reason", due: DUE })).status).toBe("open");
    session.user = admin;
    await expect(reopenTask(ids.done)).rejects.toThrow(DO_NOT_CALL_TASK_MESSAGE);
    await expect(reopenTask(ids.a)).rejects.toThrow(ConflictError);
    expect((await completeTask(ids.custom)).status).toBe("done");
    await deleteTask(ids.custom);
  });

  it("through 'Mark do not call'", async () => {
    const { lead } = await leadWithTasks(sehar.id);
    session.user = sehar;
    await markLeadDoNotCall(lead.id, "On the phone");
    expect((await tasksOf(lead.id)).filter((t) => t.status === "cancelled")).toHaveLength(2);
  });

  it("through a CSV import's do-not-call flag on an organization already in the CRM", async () => {
    const ein = "811112222";
    const name = `Import DNC ${++n}`;
    const row = (values: Record<string, string>) =>
      toCsv(ORGANIZATION_CSV_COLUMNS, [ORGANIZATION_CSV_COLUMNS.map((c) => values[c] ?? "")]);
    session.user = admin;
    await importOrganizations({ fileName: "first.csv", text: row({ Organization: name, EIN: ein, Phone: "2015550199" }) });
    const [org] = await db().select().from(organizations).where(eq(organizations.name, name));
    const [lead] = await db().select().from(leads).where(eq(leads.organizationId, org.id));
    await createTask(lead.id, callBack());
    await createTask(lead.id, { type: "follow_up", due: "2026-12-28T10:00" });
    await createTask(lead.id, { type: "custom", title: "Thank-you card", due: "2026-12-28T10:00" });
    const { events, stop } = captureEvents();
    try {
      await importOrganizations({ fileName: "second.csv", text: row({ Organization: name, EIN: ein, Status: "Do not call" }) });
    } finally {
      stop();
    }
    expect((await leadRow(lead.id)).doNotCall).toBe(true);
    const list = await tasksOf(lead.id);
    expect(list.filter((t) => t.status === "cancelled").map((t) => t.type).sort()).toEqual(["call_back", "follow_up"]);
    expect(list.filter((t) => t.status === "open").map((t) => t.type)).toEqual(["custom"]);
    const cancelRows = (await historyOf(lead.id)).filter((r) => r.kind === "task_cancelled");
    expect(cancelRows).toHaveLength(1);
    expect(cancelRows[0]).toMatchObject({ source: "import", changedById: admin.id });
    expect(cancelRows[0].note).toMatch(/^Cancelled 2 open tasks: the lead is do not call\n/);
    expect(events.filter((e) => e.type === "task.changed")).toEqual([
      expect.objectContaining({ type: "task.changed", leadId: lead.id, ownerIds: [admin.id] }),
    ]);
  });

  it("a lead that is already do not call cancels nothing more on a later change", async () => {
    const lead = await makeLead(sehar.id, { doNotCall: true, status: "do_not_call" });
    session.user = sehar;
    await createTask(lead.id, { type: "custom", title: "Archive files", due: DUE });
    await changeLeadStatus(lead.id, "not_interested");
    expect((await tasksOf(lead.id)).map((t) => t.status)).toEqual(["open"]);
    expect((await historyOf(lead.id)).some((r) => r.kind === "task_cancelled")).toBe(false);
  });
});

describe("live updates: task.changed", () => {
  it("is published with ids only, and filtered per viewer (who can see the lead, and the owners)", async () => {
    const lead = await makeLead(sehar.id);
    session.user = sehar;
    const { events, stop } = captureEvents();
    let taskId: string;
    try {
      taskId = (await createTask(lead.id, callBack())).id;
    } finally {
      stop();
    }
    const event = events.find((e) => e.type === "task.changed")!;
    expect(event).toMatchObject({ type: "task.changed", leadId: lead.id, leadAssignedRepId: sehar.id, ownerIds: [sehar.id] });
    expect(eventForViewer(event, { id: sehar.id, role: "rep" })).toMatchObject({ type: "task.changed", leadId: lead.id, mine: true });
    expect(eventForViewer(event, { id: admin.id, role: "admin" })).toMatchObject({ mine: false });
    expect(eventForViewer(event, { id: eman.id, role: "rep" })).toBeNull();
    // No lead.changed: the lead itself didn't change.
    expect(events.some((e) => e.type === "lead.changed")).toBe(false);
    expect(taskId!).toBeTruthy();

    const envelope = toEnvelope(event, "instance-a");
    expect(envelope).toEqual({ v: 1, type: "task.changed", id: event.id, origin: "instance-a", leadId: lead.id, ownerIds: [sehar.id] });
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual(envelope);
    expect(decodeEnvelope(JSON.stringify({ ...envelope, ownerIds: ["not-a-uuid"] }))).toBeNull();
  });

  it("the history rows a task writes carry the lead's status unchanged", async () => {
    const lead = await makeLead(sehar.id, { status: "voicemail" });
    session.user = sehar;
    await createTask(lead.id, callBack());
    const [row] = await db()
      .select()
      .from(leadStatusHistory)
      .where(and(eq(leadStatusHistory.leadId, lead.id), eq(leadStatusHistory.kind, "task_created")));
    expect(row).toMatchObject({ fromStatus: "voicemail", toStatus: "voicemail", source: "manual" });
  });
});
