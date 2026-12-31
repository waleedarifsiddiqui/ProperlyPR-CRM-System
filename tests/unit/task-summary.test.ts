import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leads, organizations, tasks, users, type User } from "@/db/schema";
import {
  badgeText,
  bucketNotifications,
  groupByOwner,
  groupOpenTasks,
  isNewerSummary,
  nextKarachiMidnight,
  overdueFor,
  type NotificationItem,
  type NotificationSummary,
} from "@/lib/task-summary";
import type { TaskView } from "@/lib/tasks";
import { KARACHI, zoneInstant } from "@/lib/time";
import { LeadStore, LeadStoreProvider, useTaskSummary } from "@/components/workspace/live";
import { createBellFeed } from "@/server/bell-feed";
import { InvalidInputError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, touchesTaskSummary, type WorkspaceEvent } from "@/server/events";
import { decodeEnvelope, encodeEnvelope, toEnvelope } from "@/server/events-postgres";
import { markLeadDoNotCall } from "@/server/leads";
import { rehydrateEvent } from "@/server/live-transport";
import { getTodayTasks, loadNotificationSummary, markTasksSeen } from "@/server/task-summary";
import { createTask, updateTask } from "@/server/tasks";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 3.1b: open tasks on Today and the notification bell (done rules
 * docs/done/tasks.md 2's Today half, 5 and 7). The pure grouping in
 * src/lib/task-summary.ts with a fixed "now", the bell's one query and the
 * Today loader against a real in-memory database, and the path from an event
 * to a new count on the live stream (src/server/bell-feed.ts).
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

/** Karachi wall-clock time as an instant. */
const pkt = (date: string, hour: number, minute = 0) => zoneInstant(KARACHI, date, hour, minute);

// --- Pure: grouping and the bell's lists -------------------------------------------------

function item(id: string, at: Date, extra: Partial<NotificationItem> = {}): NotificationItem {
  return {
    kind: "task",
    id,
    title: `Task ${id}`,
    at: at.toISOString(),
    leadId: `lead-${id}`,
    leadName: `Org ${id}`,
    canOpen: true,
    isNew: false,
    fromName: null,
    assignedAt: at.toISOString(),
    ...extra,
  };
}

function view(id: string, dueAt: Date, extra: Partial<TaskView> = {}): { task: TaskView } {
  return {
    task: {
      id,
      leadId: `lead-${id}`,
      type: "call_back",
      title: "Call back",
      note: null,
      dueAt: dueAt.toISOString(),
      status: "open",
      ownerId: "u1",
      ownerName: "Sehar",
      createdByName: "Sehar",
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
  };
}

describe("the bell's lists (pure)", () => {
  // 11:30 PM PKT on Dec 24 (18:30 UTC).
  const now = pkt("2026-12-24", 23, 30);

  it("puts new ones under Assigned, then overdue, then due today (the Karachi day); a task is in one list only", () => {
    const buckets = bucketNotifications(
      [
        item("late", pkt("2026-12-24", 9)),
        item("tonight", pkt("2026-12-24", 23, 50)),
        item("new-late", pkt("2026-12-22", 9), { isNew: true }),
        item("new-later", pkt("2026-12-30", 9), { isNew: true }),
        // Tomorrow in Karachi, though still Dec 24 in UTC and in New York: not due today.
        item("tomorrow", pkt("2026-12-25", 0, 10)),
      ],
      now,
    );
    expect(buckets.assigned.map((i) => i.id)).toEqual(["new-late", "new-later"]);
    expect(buckets.overdue.map((i) => i.id)).toEqual(["late"]);
    expect(buckets.dueToday.map((i) => i.id)).toEqual(["tonight"]);
  });

  it("keeps the tasks that were new when the panel opened under Assigned while it stays open", () => {
    const seen = item("seen", pkt("2026-12-24", 8));
    expect(bucketNotifications([seen], now, new Set(["seen"])).assigned).toEqual([seen]);
    expect(bucketNotifications([seen], now).overdue).toEqual([seen]);
  });

  it("after Karachi midnight a task that was due today is overdue", () => {
    const after = pkt("2026-12-25", 0, 30);
    const buckets = bucketNotifications([item("tonight", pkt("2026-12-24", 23, 50))], after);
    expect(buckets.overdue.map((i) => i.id)).toEqual(["tonight"]);
    expect(nextKarachiMidnight(now).toISOString()).toBe("2026-12-24T19:00:00.000Z");
    expect(nextKarachiMidnight(after).toISOString()).toBe("2026-12-25T19:00:00.000Z");
  });

  it("says how long a task is overdue, briefly", () => {
    expect(overdueFor(new Date(now.getTime() - 30_000), now)).toBe("1 min");
    expect(overdueFor(new Date(now.getTime() - 45 * 60_000), now)).toBe("45 min");
    expect(overdueFor(new Date(now.getTime() - 2 * 3_600_000 - 59 * 60_000), now)).toBe("2 h");
    expect(overdueFor(new Date(now.getTime() - 26 * 3_600_000), now)).toBe("1 day");
    expect(overdueFor(new Date(now.getTime() - 3 * 86_400_000), now)).toBe("3 days");
  });

  it("caps the badge's text and keeps the newest count", () => {
    expect(badgeText(7)).toBe("7");
    expect(badgeText(120)).toBe("99+");
    const older = { at: "2026-12-24T10:00:00.000Z" } as NotificationSummary;
    const newer = { at: "2026-12-24T10:00:01.000Z" } as NotificationSummary;
    expect(isNewerSummary(newer, older)).toBe(true);
    expect(isNewerSummary(older, newer)).toBe(false);
    expect(isNewerSummary(older, null)).toBe(true);
  });
});

describe("Today's order (rule 2: overdue first, rule 7: the Karachi day)", () => {
  const now = pkt("2026-12-24", 23, 30);

  it("lists overdue first, longest overdue on top, then due today, the next 7 days, then the rest", () => {
    const groups = groupOpenTasks(
      [
        view("next-month", pkt("2027-01-20", 10)),
        view("tonight", pkt("2026-12-24", 23, 45)),
        view("yesterday", pkt("2026-12-23", 10)),
        view("last-week", pkt("2026-12-17", 10)),
        view("tomorrow-early", pkt("2026-12-25", 0, 5)),
        view("in-7-days", pkt("2026-12-31", 23, 0)),
        view("in-8-days", pkt("2027-01-01", 9, 0)),
        view("done-late", pkt("2026-12-01", 10), { status: "done" }),
      ],
      now,
    );
    expect(groups.overdue.map((g) => g.task.id)).toEqual(["last-week", "yesterday"]);
    expect(groups.today.map((g) => g.task.id)).toEqual(["tonight"]);
    expect(groups.later.map((g) => g.task.id)).toEqual(["tomorrow-early", "in-7-days"]);
    expect(groups.beyond.map((g) => g.task.id)).toEqual(["in-8-days", "next-month"]);
  });

  it("groups everyone's tasks by owner: the viewer first, then by name, nobody last", () => {
    const groups = groupByOwner(
      [
        view("a", now, { ownerId: "u2", ownerName: "Zara" }),
        view("b", now, { ownerId: null, ownerName: null }),
        view("c", now, { ownerId: "me", ownerName: "Waleed" }),
        view("d", now, { ownerId: "u3", ownerName: "Eman" }),
        view("e", now, { ownerId: "u2", ownerName: "Zara" }),
      ],
      "me",
    );
    expect(groups.map((g) => [g.ownerName, g.you, g.items.length])).toEqual([
      ["Waleed", true, 1],
      ["Eman", false, 1],
      ["Zara", false, 2],
      [null, false, 1],
    ]);
  });
});

// --- Server ---------------------------------------------------------------------------------

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeUser(label: string, values: Partial<Pick<User, "name" | "role">> = {}) {
  const email = `${label}${++n}@properlypr.com`;
  await db()
    .insert(users)
    .values({ email, name: values.name ?? label, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

async function makeLead(repId: string | null, values: { deleted?: boolean; doNotCall?: boolean; name?: string } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({
      name: values.name ?? `Bell test ${++n}`,
      assignedRepId: repId,
      mailingAddress: "500 Main St, Houston, TX 77002",
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      assignedRepId: repId,
      phone: `713555${String(1000 + n).padStart(4, "0")}`,
      status: "interested",
      doNotCall: values.doNotCall ?? false,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return lead;
}

/** A task straight into the table (any due time, any giver; `legacy`: written before migration 0023). */
async function addTask(
  lead: { id: string; organizationId: string },
  ownerId: string | null,
  dueAt: Date,
  {
    by = ownerId,
    at = new Date("2026-12-20T00:00:00.000Z"),
    status = "open",
    title = "Call back",
    legacy = false,
  }: { by?: string | null; at?: Date; status?: string; title?: string; legacy?: boolean } = {},
) {
  const [row] = await db()
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: lead.organizationId,
      ownerId,
      createdById: by,
      type: "call_back",
      title,
      dueAt,
      status,
      createdAt: at,
      ...(legacy ? {} : { assignedById: by, assignedAt: at }),
    })
    .returning();
  return row;
}

async function seenAt(userId: string) {
  const [row] = await db().select({ seen: users.tasksSeenAt }).from(users).where(eq(users.id, userId));
  return row.seen;
}

function captureEvents(): { events: WorkspaceEvent[]; stop: () => void } {
  const events: WorkspaceEvent[] = [];
  const stop = subscribeToEvents((e) => events.push(e));
  return { events, stop };
}

beforeAll(async () => {
  session.db = db();
  admin = await makeUser("admin", { name: "Waleed", role: "admin" });
});

beforeEach(() => {
  session.db = db();
  session.user = admin;
});

describe("the bell's count (rule 5), one query per person", () => {
  // 10:00 AM PKT on Dec 24.
  const now = pkt("2026-12-24", 10);

  it("counts only the person's own open tasks: overdue and due today (Karachi day), not later, done or others'", async () => {
    const rep = await makeUser("rep");
    const other = await makeUser("other");
    const lead = await makeLead(rep.id);
    await addTask(lead, rep.id, pkt("2026-12-23", 15)); // overdue
    await addTask(lead, rep.id, pkt("2026-12-24", 9, 59)); // overdue, this morning
    await addTask(lead, rep.id, pkt("2026-12-24", 23, 59)); // due today
    await addTask(lead, rep.id, pkt("2026-12-25", 0, 0)); // tomorrow: not on the bell
    await addTask(lead, rep.id, pkt("2026-12-22", 10), { status: "done" });
    await addTask(lead, rep.id, pkt("2026-12-22", 10), { status: "cancelled" });
    await addTask(lead, other.id, pkt("2026-12-23", 10)); // someone else's
    await addTask(lead, null, pkt("2026-12-23", 10)); // nobody's

    const summary = await loadNotificationSummary(db(), rep, now);
    expect(summary.counts).toEqual({ overdue: 2, dueToday: 1, assigned: 0, total: 3 });
    expect(summary.items.map((i) => i.at)).toEqual([
      pkt("2026-12-23", 15).toISOString(),
      pkt("2026-12-24", 9, 59).toISOString(),
      pkt("2026-12-24", 23, 59).toISOString(),
    ]);
    expect(summary.day).toBe("2026-12-24");
    expect(summary.items[0]).toMatchObject({ kind: "task", leadId: lead.id, canOpen: true, isNew: false });

    const theirs = await loadNotificationSummary(db(), other, now);
    expect(theirs.counts).toEqual({ overdue: 1, dueToday: 0, assigned: 0, total: 1 });
  });

  it("at the Karachi day boundary: 11:30 PM a task at 11:50 PM is due today; past midnight it is overdue and tomorrow's isn't counted yet", async () => {
    const rep = await makeUser("night");
    const lead = await makeLead(rep.id);
    await addTask(lead, rep.id, pkt("2026-12-24", 23, 50));
    await addTask(lead, rep.id, pkt("2026-12-25", 0, 10));
    await addTask(lead, rep.id, pkt("2026-12-25", 23, 0));

    expect((await loadNotificationSummary(db(), rep, pkt("2026-12-24", 23, 30))).counts).toEqual({
      overdue: 0,
      dueToday: 1,
      assigned: 0,
      total: 1,
    });
    // 00:20 PKT on the 25th (still Dec 24 in UTC and in New York).
    expect((await loadNotificationSummary(db(), rep, pkt("2026-12-25", 0, 20))).counts).toEqual({
      overdue: 2,
      dueToday: 1,
      assigned: 0,
      total: 3,
    });
  });

  it("a task someone else gave them is new until they look (tasks_seen_at null, then set); their own never is", async () => {
    const rep = await makeUser("assigned");
    const lead = await makeLead(rep.id);
    const given = await addTask(lead, rep.id, pkt("2027-01-05", 10), { by: admin.id, at: new Date("2026-12-24T04:00:00.000Z") });
    await addTask(lead, rep.id, pkt("2027-01-06", 10), { at: new Date("2026-12-24T04:00:00.000Z") }); // their own
    const dueAndGiven = await addTask(lead, rep.id, pkt("2026-12-24", 12), { by: admin.id, at: new Date("2026-12-24T04:30:00.000Z") });

    expect(await seenAt(rep.id)).toBeNull();
    let summary = await loadNotificationSummary(db(), rep, now);
    // New ones (soonest due first); the one due today counts once, as new.
    expect(summary.counts).toEqual({ overdue: 0, dueToday: 0, assigned: 2, total: 2 });
    expect(summary.items.map((i) => [i.id, i.isNew, i.fromName])).toEqual([
      [dueAndGiven.id, true, "Waleed"],
      [given.id, true, "Waleed"],
    ]);

    session.user = rep;
    summary = await markTasksSeen([given.id, dueAndGiven.id]);
    expect((await seenAt(rep.id))?.toISOString()).toBe("2026-12-24T04:30:00.000Z");
    // The reply is the new count (as of the real clock): nothing new any more.
    expect(summary.counts.assigned).toBe(0);
    // At 10 AM PKT on the 24th: the later one has gone (not due today); the one due today is now just due today.
    summary = await loadNotificationSummary(db(), rep, now);
    expect(summary.counts).toEqual({ overdue: 0, dueToday: 1, assigned: 0, total: 1 });
    expect(summary.items.map((i) => i.id)).toEqual([dueAndGiven.id]);

    // Given after the panel was drawn: still new.
    const later = await addTask(lead, rep.id, pkt("2027-01-07", 10), { by: admin.id, at: new Date("2026-12-24T04:31:00.000Z") });
    summary = await loadNotificationSummary(db(), rep, now);
    expect(summary.items.filter((i) => i.isNew).map((i) => i.id)).toEqual([later.id]);
  });

  it("marking seen never moves the mark back, ignores tasks that aren't theirs, and refuses junk", async () => {
    const rep = await makeUser("marks");
    const other = await makeUser("marks-other");
    const lead = await makeLead(null);
    const early = await addTask(lead, rep.id, pkt("2027-01-05", 10), { by: admin.id, at: new Date("2026-12-24T01:00:00.000Z") });
    const late = await addTask(lead, rep.id, pkt("2027-01-05", 10), { by: admin.id, at: new Date("2026-12-24T03:00:00.000Z") });
    const notTheirs = await addTask(lead, other.id, pkt("2027-01-05", 10), { by: admin.id, at: new Date("2026-12-24T09:00:00.000Z") });

    session.user = rep;
    await markTasksSeen([late.id]);
    await markTasksSeen([early.id]);
    expect((await seenAt(rep.id))?.toISOString()).toBe("2026-12-24T03:00:00.000Z");
    await markTasksSeen([notTheirs.id]);
    expect((await seenAt(rep.id))?.toISOString()).toBe("2026-12-24T03:00:00.000Z");
    expect(await seenAt(other.id)).toBeNull();
    await expect(markTasksSeen(["not-a-uuid"])).rejects.toThrow(InvalidInputError);
    await expect(markTasksSeen("x")).rejects.toThrow(InvalidInputError);
    session.user = null;
    await expect(markTasksSeen([late.id])).rejects.toThrow("NEXT_REDIRECT");
  });

  it("marking seen tells the person's other screens (tasks.seen), and only theirs", async () => {
    const rep = await makeUser("tells");
    const lead = await makeLead(rep.id);
    const given = await addTask(lead, rep.id, pkt("2027-01-05", 10), { by: admin.id });
    session.user = rep;
    const { events, stop } = captureEvents();
    try {
      await markTasksSeen([given.id]);
    } finally {
      stop();
    }
    const seen = events.find((e) => e.type === "tasks.seen");
    expect(seen).toMatchObject({ type: "tasks.seen", userId: rep.id });
    expect(touchesTaskSummary(seen!, rep.id, new Set())).toBe(true);
    expect(touchesTaskSummary(seen!, admin.id, new Set())).toBe(false);
    // No browser receives the event itself.
    expect(eventForViewer(seen!, { id: rep.id, role: "rep" })).toBeNull();
  });

  it("an admin giving a task to a rep (new or by editing it) makes it new for the rep; an admin's task for themselves isn't", async () => {
    const rep = await makeUser("given");
    const lead = await makeLead(rep.id);
    session.user = admin;
    const created = await createTask(lead.id, { type: "follow_up", due: "2027-01-10T10:00", ownerId: rep.id });
    const mine = await createTask(lead.id, { type: "follow_up", due: "2027-01-11T10:00" });
    let summary = await loadNotificationSummary(db(), rep);
    expect(summary.items.filter((i) => i.isNew).map((i) => i.id)).toEqual([created.id]);
    expect((await loadNotificationSummary(db(), admin)).items.some((i) => i.id === mine.id)).toBe(false);

    session.user = rep;
    await markTasksSeen([created.id]);
    expect((await loadNotificationSummary(db(), rep)).counts.assigned).toBe(0);

    // The admin hands their own task over: new for the rep.
    session.user = admin;
    await updateTask(mine.id, { type: "follow_up", due: "2027-01-11T10:00", ownerId: rep.id });
    summary = await loadNotificationSummary(db(), rep);
    expect(summary.items.filter((i) => i.isNew).map((i) => i.id)).toEqual([mine.id]);
  });

  it("tasks written before migration 0023 fall back to who made them and when", async () => {
    const rep = await makeUser("legacy");
    const lead = await makeLead(rep.id);
    const byAdmin = await addTask(lead, rep.id, pkt("2027-01-05", 10), { by: admin.id, legacy: true });
    await addTask(lead, rep.id, pkt("2027-01-06", 10), { legacy: true });
    const summary = await loadNotificationSummary(db(), rep, now);
    expect(summary.items.map((i) => [i.id, i.isNew])).toEqual([[byAdmin.id, true]]);
  });

  it("rows on a lead in Trash or now another rep's can't be opened from the bell", async () => {
    const rep = await makeUser("blocked");
    const other = await makeUser("blocked-other");
    const trashed = await makeLead(rep.id, { deleted: true });
    const moved = await makeLead(other.id);
    await addTask(trashed, rep.id, pkt("2026-12-23", 10));
    await addTask(moved, rep.id, pkt("2026-12-23", 11));
    const summary = await loadNotificationSummary(db(), rep, now);
    expect(summary.counts.total).toBe(2);
    expect(summary.items.map((i) => i.canOpen)).toEqual([false, false]);
  });
});

describe("Today's tasks (rule 2)", () => {
  it("lists the viewer's open tasks soonest first, with the lead marked in Trash, do not call or someone else's", async () => {
    const rep = await makeUser("today");
    const other = await makeUser("today-other");
    const plain = await makeLead(rep.id, { name: "Plain" });
    const dnc = await makeLead(rep.id, { name: "Dnc", doNotCall: true });
    const trashed = await makeLead(rep.id, { name: "Trashed", deleted: true });
    const moved = await makeLead(other.id, { name: "Moved" });
    await addTask(plain, rep.id, pkt("2026-12-30", 10), { title: "Later" });
    await addTask(dnc, rep.id, pkt("2026-12-20", 10), { title: "Overdue on dnc" });
    await addTask(trashed, rep.id, pkt("2026-12-21", 10), { title: "In trash" });
    await addTask(moved, rep.id, pkt("2026-12-22", 10), { title: "Moved away" });
    await addTask(plain, rep.id, pkt("2026-12-19", 10), { title: "Done", status: "done" });
    await addTask(plain, other.id, pkt("2026-12-19", 10), { title: "Someone else's" });

    session.user = rep;
    const today = await getTodayTasks({ now: pkt("2026-12-24", 10) });
    expect(today).toMatchObject({ scope: "mine", truncated: false, canSeeEveryone: false, now: pkt("2026-12-24", 10).toISOString() });
    expect(today.tasks.map((t) => t.task.title)).toEqual(["Overdue on dnc", "In trash", "Moved away", "Later"]);
    expect(today.tasks.map((t) => [t.lead.doNotCall, t.lead.outreachBlock, t.lead.inTrash, t.lead.canOpen])).toEqual([
      [true, "do_not_call", false, true],
      [false, null, true, false],
      [false, null, false, false],
      [false, null, false, true],
    ]);
    expect(today.tasks.every((t) => t.task.canManage)).toBe(true);
    // A lead since given to another rep: its name only, not its contact details.
    expect(today.tasks[2].lead).toMatchObject({ organizationName: "Moved", phone: null, workingEmail: null, mailingAddress: null, personName: null });
    expect(today.tasks[3].lead.phone).not.toBeNull();

    // A rep asking for everyone's gets their own.
    expect((await getTodayTasks({ everyone: true })).scope).toBe("mine");
  });

  it("an admin's everyone's tasks lists every open task, any owner", async () => {
    const rep = await makeUser("everyone");
    const lead = await makeLead(rep.id);
    const theirs = await addTask(lead, rep.id, pkt("2026-12-20", 10));
    const nobodys = await addTask(lead, null, pkt("2026-12-20", 11));
    session.user = admin;
    const mine = await getTodayTasks();
    expect(mine.scope).toBe("mine");
    expect(mine.tasks.some((t) => t.task.id === theirs.id)).toBe(false);
    const all = await getTodayTasks({ everyone: true });
    expect(all).toMatchObject({ scope: "everyone", canSeeEveryone: true });
    const ids = all.tasks.map((t) => t.task.id);
    expect(ids).toEqual(expect.arrayContaining([theirs.id, nobodys.id]));
    expect(all.tasks.find((t) => t.task.id === theirs.id)?.task).toMatchObject({ ownerId: rep.id, canManage: true });
  });
});

// --- Event → new count -------------------------------------------------------------------------

describe("from an event to a new count on the stream (rule 5: live, without refresh)", () => {
  const summary = (total: number, leadIds: string[] = []): NotificationSummary => ({
    at: new Date().toISOString(),
    day: "2026-12-24",
    counts: { overdue: total, dueToday: 0, assigned: 0, total },
    items: leadIds.map((leadId, i) => ({ ...item(String(i), new Date()), leadId })),
    notifications: { unread: 0, items: [] },
  });
  const taskChanged = (ownerIds: string[], leadId = "11111111-1111-4111-8111-111111111111"): WorkspaceEvent => ({
    type: "task.changed",
    id: crypto.randomUUID(),
    leadId,
    leadAssignedRepId: null,
    ownerIds,
  });
  const parse = (text: string) => JSON.parse(text.split("\ndata: ")[1]) as { type: string; summary: NotificationSummary; snapshot?: boolean };

  it("counts once when the stream opens (a snapshot), then again for a change to the person's own tasks only", async () => {
    const sent: string[] = [];
    let count = 2;
    const load = vi.fn(async () => summary(count, ["lead-a"]));
    const feed = createBellFeed({ viewerId: () => "me", load, send: (t) => sent.push(t) });

    const first = await feed.first();
    expect(first).toContain("event: tasks.summary\n");
    expect(parse(first!)).toMatchObject({ type: "tasks.summary", snapshot: true, summary: { counts: { total: 2 } } });

    feed.onEvent(taskChanged(["someone-else"]));
    feed.onEvent({ type: "users.changed", id: "u", pendingCount: 1, subjectId: null });
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);

    count = 1;
    feed.onEvent(taskChanged(["someone-else", "me"]));
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(sent.map(parse)).toMatchObject([{ type: "tasks.summary", summary: { counts: { total: 1 } } }]);
    expect(parse(sent[0]).snapshot).toBeUndefined();
  });

  it("a burst of changes costs at most two counts, and the last one sent is the latest", async () => {
    const sent: string[] = [];
    let release: () => void = () => {};
    let calls = 0;
    const load = vi.fn(async () => {
      calls++;
      const mine = calls;
      if (mine === 1) await new Promise<void>((resolve) => (release = resolve));
      return summary(mine);
    });
    const feed = createBellFeed({ viewerId: () => "me", load, send: (t) => sent.push(t) });
    feed.onEvent(taskChanged(["me"]));
    feed.onEvent(taskChanged(["me"]));
    feed.onEvent(taskChanged(["me"]));
    release();
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(sent.map((t) => parse(t).summary.counts.total)).toEqual([1, 2]);
  });

  it("recounts for a change to a lead the bell lists (Trash, another rep, a new name) and for any import", async () => {
    const load = vi.fn(async () => summary(1, ["lead-a"]));
    const feed = createBellFeed({ viewerId: () => "me", load, send: () => {} });
    await feed.first();
    const leadChanged = (id: string) =>
      ({ type: "lead.changed", id: crypto.randomUUID(), lead: { id }, change: {}, previousAssignedRepId: null }) as unknown as WorkspaceEvent;
    feed.onEvent(leadChanged("lead-b"));
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(1);
    feed.onEvent(leadChanged("lead-a"));
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(2);
    feed.onEvent({ type: "leads.imported", id: "i", batchId: "b", reassigned: [] });
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("recount() counts again and sends it without an event (the stream calls it when the person's role changes)", async () => {
    const sent: string[] = [];
    const load = vi.fn(async () => summary(3, ["lead-a"]));
    const feed = createBellFeed({ viewerId: () => "me", load, send: (t) => sent.push(t) });
    await feed.first();
    feed.recount();
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(sent.map((t) => parse(t).summary.counts.total)).toEqual([3]);
  });

  it("a failed count is logged and the next change counts again", async () => {
    const log = { error: vi.fn() };
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("db down");
      return summary(4);
    });
    const sent: string[] = [];
    const feed = createBellFeed({ viewerId: () => "me", load, send: (t) => sent.push(t), log });
    expect(await feed.first()).toBeNull();
    feed.onEvent(taskChanged(["me"]));
    await feed.idle();
    expect(log.error).toHaveBeenCalledTimes(2);
    fail = false;
    feed.onEvent(taskChanged(["me"]));
    await feed.idle();
    expect(sent.map((t) => parse(t).summary.counts.total)).toEqual([4]);
  });

  it("marking a lead do not call publishes task.changed for its tasks' owner, which recounts their bell", async () => {
    const rep = await makeUser("dnc-bell");
    const lead = await makeLead(rep.id);
    session.user = rep;
    await createTask(lead.id, { type: "call_back", due: "2026-12-24T09:00" });
    const before = await loadNotificationSummary(db(), rep, pkt("2026-12-24", 10));
    expect(before.counts.total).toBe(1);
    const { events, stop } = captureEvents();
    try {
      await markLeadDoNotCall(lead.id, "Asked us to stop");
    } finally {
      stop();
    }
    const changed = events.filter((e) => e.type === "task.changed");
    expect(changed).toHaveLength(1);
    expect(touchesTaskSummary(changed[0], rep.id, new Set())).toBe(true);
    expect((await loadNotificationSummary(db(), rep, pkt("2026-12-24", 10))).counts.total).toBe(0);
  });

  it("tasks.seen crosses server instances as it is", async () => {
    const userId = "22222222-2222-4222-8222-222222222222";
    const envelope = toEnvelope({ type: "tasks.seen", id: "e1", userId }, "instance-a");
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual({ v: 1, type: "tasks.seen", id: "e1", origin: "instance-a", userId });
    expect(decodeEnvelope(JSON.stringify({ ...envelope, userId: "nope" }))).toBeNull();
    expect(await rehydrateEvent(db(), envelope)).toEqual({ type: "tasks.seen", id: "e1", userId });
  });
});

describe("the bell in the browser's store", () => {
  const at = (iso: string, total: number): NotificationSummary => ({
    at: iso,
    day: "2026-12-24",
    counts: { overdue: total, dueToday: 0, assigned: 0, total },
    items: [],
    notifications: { unread: 0, items: [] },
  });

  it("keeps the newest summary, whether from the stream or a reply, and doesn't refresh the page for it", () => {
    const store = new LeadStore();
    expect(store.receive({ type: "tasks.summary", id: "s1", summary: at("2026-12-24T05:00:01.000Z", 3), snapshot: true })).toBe(false);
    expect(store.taskSummary?.counts.total).toBe(3);
    store.setTaskSummary(at("2026-12-24T05:00:00.000Z", 9)); // older: ignored
    expect(store.taskSummary?.counts.total).toBe(3);
    store.receive({ type: "tasks.summary", id: "s2", summary: at("2026-12-24T05:00:02.000Z", 2) });
    expect(store.taskSummary?.counts.total).toBe(2);
  });

  it("is not in the server's HTML or the hydrating render, whatever the store holds (no hydration mismatch)", () => {
    const store = new LeadStore();
    store.setTaskSummary(at("2026-12-24T05:00:00.000Z", 5));
    function Probe() {
      const summary = useTaskSummary();
      return createElement("span", null, summary ? `count ${summary.counts.total}` : "no count");
    }
    const props = { store } as Parameters<typeof LeadStoreProvider>[0];
    expect(renderToString(createElement(LeadStoreProvider, props, createElement(Probe)))).toContain("no count");
  });
});
