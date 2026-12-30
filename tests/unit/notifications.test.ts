import { and, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, leads, notifications, organizations, reviewItems, users, type User } from "@/db/schema";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import {
  notificationBlockedText,
  notificationByline,
  notificationSubject,
  notificationTitle,
  REVIEW_REASON_NOTICE,
  type LeadNotification,
} from "@/lib/notifications";
import { badgeCount, type NotificationSummary } from "@/lib/task-summary";
import { createBellFeed } from "@/server/bell-feed";
import { attachCallToLead } from "@/server/call-review";
import { NotFoundError } from "@/server/errors";
import {
  eventForViewer,
  MAX_NOTIFIED_USERS,
  publishNotificationsChanged,
  subscribeToEvents,
  touchesTaskSummary,
  type WorkspaceEvent,
} from "@/server/events";
import { decodeEnvelope, encodeEnvelope, toEnvelope } from "@/server/events-postgres";
import { importOrganizations } from "@/server/imports";
import { handleInstantlyWebhook } from "@/server/instantly";
import { connectInstantlyWebhooks, setInstantlyClientForTests } from "@/server/instantly-settings";
import { handleJustCallWebhook } from "@/server/justcall";
import { assignRep, claimLead, unassignLead } from "@/server/leads";
import { rehydrateEvent } from "@/server/live-transport";
import {
  insertReviewItemsInTx,
  labelActor,
  loadLeadNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  personActor,
} from "@/server/notifications";
import { createOrganization, updateOrganizationDetails } from "@/server/organizations";
import { loadNotificationSummary } from "@/server/task-summary";
import { trashOrganization } from "@/server/trash";
import { setupTestDb } from "../helpers/db";
import { createFakeInstantly } from "../helpers/fake-instantly";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 3.2a: notifications in the bell (done rules docs/done/notifications.md
 * 1(a), 1(b), 2, 3, 4, 5's privacy half and 6), against a real in-memory
 * database through the real server functions:
 *
 * - 1(a): a lead given to a rep by someone else notifies them, whichever path
 *   gives it (the slide-over and bulk assign, "Add organization", a CSV
 *   import); claiming one yourself, assigning one to yourself, unassigning
 *   and re-assigning the same rep notify nobody;
 * - 1(b): a Review item on a lead with a rep notifies that rep (the record's
 *   Edit, a JustCall wrong number, a CSV import); an item with no lead, or on
 *   an unassigned lead or one in Trash, notifies nobody;
 * - 2: the bell's summary carries them, newest first, says who did it and
 *   when (PKT), and a lead the person can no longer open still shows and
 *   says why; the badge is unread notifications plus the task count;
 * - 3: reading one marks it read for that person only and tells their other
 *   screens (`notification.changed`), live on the stream and across instances;
 * - 5: a person reads and marks only their own; an admin can't read or mark
 *   anyone else's.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", async () => {
  const { ForbiddenError: Forbidden } = await import("@/server/errors");
  return {
    requireUser: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      return session.user;
    }),
    // Settings → Instantly (connecting the webhook for the unmatched-reply case) is admins only.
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

let admin: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

async function makeUser(label: string, values: Partial<Pick<User, "name" | "role" | "canAssignReps">> = {}) {
  const email = `notif.${label}${++n}@properlypr.com`;
  await db()
    .insert(users)
    .values({ email, name: values.name ?? `${label[0].toUpperCase()}${label.slice(1)}${n}`, role: "rep", status: "approved", ...values });
  return userByEmail(db(), email);
}

function phone(): string {
  return `415777${String(1000 + ++n).padStart(4, "0")}`;
}

async function makeLead(repId: string | null, values: { deleted?: boolean; phone?: string | null; name?: string; doNotCall?: boolean } = {}) {
  const [org] = await db()
    .insert(organizations)
    .values({ name: values.name ?? `Notify test ${++n}`, assignedRepId: repId, deletedAt: values.deleted ? new Date() : null })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      assignedRepId: repId,
      phone: values.phone === undefined ? phone() : values.phone,
      status: values.doNotCall ? "do_not_call" : "new",
      doNotCall: values.doNotCall ?? false,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return { org, lead };
}

const SECRET = "notify-test-secret";
const URL_ = "https://crm.example.test/api/justcall/webhook";

/** Posts a body as JustCall would, signed, through the same function the webhook route uses. */
function deliver(body: { type: string } & Record<string, unknown>) {
  return handleJustCallWebhook(
    { body: JSON.stringify(body), headers: new Headers(justCallHeaders(body.type, { secret: SECRET, webhookUrl: URL_ })) },
    {
      env: { JUSTCALL_WEBHOOK_SECRET: SECRET, JUSTCALL_WEBHOOK_URL: URL_ },
      now: new Date(),
      db: async () => db(),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
  );
}

async function rowsFor(userId: string) {
  return db().select().from(notifications).where(eq(notifications.userId, userId));
}

/** Runs `work` and returns whose bells were told (`notification.changed`), and every other event. */
async function capture<T>(work: () => Promise<T>): Promise<{ result: T; notified: string[]; events: WorkspaceEvent[] }> {
  const notified: string[] = [];
  const events: WorkspaceEvent[] = [];
  const stop = subscribeToEvents((e) => (e.type === "notification.changed" ? notified.push(...e.userIds) : events.push(e)));
  try {
    return { result: await work(), notified, events };
  } finally {
    stop();
  }
}

beforeAll(async () => {
  session.db = db();
  admin = await makeUser("admin", { name: "Waleed", role: "admin" });
});

beforeEach(() => {
  session.db = db();
  session.user = admin;
});

// --- Pure: the wording -----------------------------------------------------------------

describe("what a notification says (rule 2)", () => {
  const base: LeadNotification = {
    kind: "lead_assigned",
    id: "n1",
    at: "2026-12-24T10:05:00.000Z",
    read: false,
    leadId: "l1",
    leadName: "Houston Food Bank",
    call: null,
    canOpen: true,
    blocked: null,
    actorName: "Waleed",
    reviewReason: null,
  };

  it("names what happened, who did it and when, in Pakistan time", () => {
    expect(notificationTitle(base)).toBe("Lead assigned to you");
    expect(notificationTitle({ kind: "review_item", reviewReason: "email_bounced" })).toBe("Review item: Email bounced");
    expect(notificationTitle({ kind: "review_item", reviewReason: "wrong_number" })).toBe("Review item: Wrong number reported from a call");
    expect(notificationTitle({ kind: "review_item", reviewReason: null })).toBe("New Review item");
    // 10:05 UTC is 3:05 PM in Karachi (UTC+5, no daylight saving).
    expect(notificationByline(base)).toBe("By Waleed · Dec 24, 2026, 3:05 PM PKT");
    expect(notificationByline({ ...base, actorName: null })).toBe("Dec 24, 2026, 3:05 PM PKT");
    // Unit 5.4 added `email_unmatched` and `email_set_aside` (15).
    expect(Object.keys(REVIEW_REASON_NOTICE)).toHaveLength(15);
  });

  it("says why a lead can't be opened instead of opening it", () => {
    expect(notificationBlockedText("trash")).toBe("This lead is in Trash, so it can't be opened.");
    expect(notificationBlockedText("another_rep")).toBe("This lead is now another rep's, so it can't be opened.");
  });

  it("the badge is unread notifications plus the task count the bell already shows", () => {
    const summary = (tasks: number, unread: number) =>
      ({ counts: { overdue: tasks, dueToday: 0, assigned: 0, total: tasks }, notifications: { unread, items: [] } }) as Pick<
        NotificationSummary,
        "counts" | "notifications"
      >;
    expect(badgeCount(summary(2, 3))).toBe(5);
    expect(badgeCount(summary(0, 0))).toBe(0);
    expect(badgeCount(null)).toBeNull();
  });
});

// --- Rule 1(a): assigned to them by someone else ----------------------------------------

describe("a lead assigned to a rep by someone else (rule 1(a))", () => {
  it("an admin assigning a lead tells the rep, in the same transaction, and publishes after the commit", async () => {
    const rep = await makeUser("assignee");
    const { lead } = await makeLead(null);
    const { notified, events } = await capture(() => assignRep([lead.id], rep.id));
    expect(notified).toEqual([rep.id]);
    // The lead's own event goes first; the bell's after it.
    expect(events.map((e) => e.type)).toEqual(["lead.changed"]);
    const rows = await rowsFor(rep.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "lead_assigned", leadId: lead.id, actorId: admin.id, readAt: null, reviewItemId: null });
  });

  it("reassigning from one rep to another tells the new rep only; bulk assign tells them once per lead", async () => {
    const from = await makeUser("from");
    const to = await makeUser("to");
    const a = await makeLead(from.id);
    const b = await makeLead(from.id);
    const { notified } = await capture(() => assignRep([a.lead.id, b.lead.id], to.id));
    expect(notified).toEqual([to.id, to.id]);
    expect((await rowsFor(to.id)).map((r) => r.leadId).sort()).toEqual([a.lead.id, b.lead.id].sort());
    expect(await rowsFor(from.id)).toHaveLength(0);
  });

  it("claiming a lead yourself, assigning one to yourself, unassigning and the same rep again notify nobody", async () => {
    const rep = await makeUser("claimer");
    const assigner = await makeUser("assigner", { canAssignReps: true });
    const free = await makeLead(null);
    session.user = rep;
    const claimed = await capture(() => claimLead(free.lead.id));
    expect(claimed.notified).toEqual([]);
    expect(await rowsFor(rep.id)).toHaveLength(0);

    // A rep allowed to assign reps gives an unassigned lead to themselves: their own doing.
    const another = await makeLead(null);
    session.user = assigner;
    expect((await capture(() => assignRep([another.lead.id], assigner.id))).notified).toEqual([]);
    expect(await rowsFor(assigner.id)).toHaveLength(0);

    // An admin assigning a lead to themselves.
    session.user = admin;
    const own = await makeLead(null);
    expect((await capture(() => assignRep([own.lead.id], admin.id))).notified).toEqual([]);
    expect(await rowsFor(admin.id)).toHaveLength(0);

    // Unassigning, and the rep it already has.
    expect((await capture(() => unassignLead(free.lead.id))).notified).toEqual([]);
    const kept = await makeLead(rep.id);
    expect((await capture(() => assignRep([kept.lead.id], rep.id))).notified).toEqual([]);
    expect(await rowsFor(rep.id)).toHaveLength(0);
  });

  it("\"Add organization\" for someone else tells them; for yourself it doesn't", async () => {
    const rep = await makeUser("added");
    const forRep = await capture(() => createOrganization({ values: { name: `Notify added ${++n}`, phone: phone() }, assignedRepId: rep.id }));
    expect(forRep.result.state).toBe("created");
    expect(forRep.notified).toEqual([rep.id]);
    expect(await rowsFor(rep.id)).toEqual([expect.objectContaining({ kind: "lead_assigned", actorId: admin.id })]);

    session.user = rep;
    const mine = await capture(() => createOrganization({ values: { name: `Notify mine ${++n}`, phone: phone() }, assignedRepId: rep.id }));
    expect(mine.result.state).toBe("created");
    expect(mine.notified).toEqual([]);
    expect(await rowsFor(rep.id)).toHaveLength(1);
  });

  it("a call claiming an unassigned lead for the rep who made it notifies nobody, from the webhook or attached by an admin on Review", async () => {
    const rep = await makeUser("caller");
    // Matched live: JustCall's webhook gives the unassigned lead to the rep who called it.
    const number = phone();
    const live = await makeLead(null, { phone: number });
    const liveId = 7_800_000 + ++n;
    const claimed = await capture(() =>
      deliver(callCompletedBody(URL_, { id: liveId, contactNumber: `1${number}`, agentEmail: rep.email, direction: "Outgoing" })),
    );
    expect((await db().select().from(leads).where(eq(leads.id, live.lead.id)))[0].assignedRepId).toBe(rep.id);
    expect(claimed.notified).toEqual([]);

    // Unmatched, then an admin attaches it from Review to an unassigned lead: the rep's own call claims it.
    const target = await makeLead(null);
    const strayId = 7_800_000 + ++n;
    await deliver(callCompletedBody(URL_, { id: strayId, contactNumber: `1${phone()}`, agentEmail: rep.email, direction: "Outgoing" }));
    const [call] = await db().select().from(calls).where(eq(calls.justcallCallId, String(strayId)));
    const [item] = await db().select().from(reviewItems).where(sql`${reviewItems.details} ->> 'callId' = ${call.id}`);
    expect(item.reason).toBe("unmatched_call");
    session.user = admin;
    const attached = await capture(() => attachCallToLead(item.id, target.lead.id));
    expect((await db().select().from(leads).where(eq(leads.id, target.lead.id)))[0].assignedRepId).toBe(rep.id);
    expect(attached.notified).toEqual([]);
    // The only notification is the unmatched call's own (rule 8), from before it was attached; no "Lead assigned to you".
    expect((await rowsFor(rep.id)).map((r) => [r.kind, r.leadId, r.reviewItemId])).toEqual([["review_item", null, item.id]]);
  });

  it("a CSV import by an admin tells the rep of each lead it gives them (and of its Review items); the rep's own import doesn't", async () => {
    // "Assigned rep" holds a first name, matched to exactly one approved user.
    const first = `Importee${++n}`;
    const rep = await makeUser("importee", { name: `${first} Rep` });
    const header = ORGANIZATION_CSV_COLUMNS;
    const row = (name: string, values: Partial<Record<(typeof header)[number], string>>) =>
      header.map((c) => (c === "Organization" ? name : (values[c] ?? "")));
    const withPhone = `Notify import ${++n}`;
    const noPhone = `Notify import ${++n}`;
    const text = toCsv(header, [
      row(withPhone, { Phone: phone(), "Assigned rep": first }),
      // No phone: a "missing phone" Review item on the rep's new lead.
      row(noPhone, { "Assigned rep": first }),
    ]);
    const { notified } = await capture(() => importOrganizations({ fileName: "notify.csv", text }));
    expect(notified).toEqual([rep.id]);
    const rows = await rowsFor(rep.id);
    expect(rows.filter((r) => r.kind === "lead_assigned")).toHaveLength(2);
    expect(rows.filter((r) => r.kind === "review_item")).toHaveLength(1);
    expect(rows.every((r) => r.actorId === admin.id)).toBe(true);

    session.user = rep;
    const own = toCsv(header, [row(`Notify own import ${++n}`, { Phone: phone(), "Assigned rep": first })]);
    expect((await capture(() => importOrganizations({ fileName: "mine.csv", text: own }))).notified).toEqual([]);
    expect(await rowsFor(rep.id)).toHaveLength(3);
  });
});

// --- Rule 1(b): a Review item on a lead of theirs ---------------------------------------

describe("a Review item on a rep's lead (rule 1(b))", () => {
  it("tells the lead's rep once per item; an item with no lead, or on an unassigned lead or one in Trash, tells nobody", async () => {
    const rep = await makeUser("reviewed");
    const theirs = await makeLead(rep.id);
    const unassigned = await makeLead(null);
    const trashed = await makeLead(rep.id, { deleted: true });
    const result = await db().transaction((tx) =>
      insertReviewItemsInTx(
        tx,
        [
          { organizationId: theirs.org.id, leadId: theirs.lead.id, reason: "email_bounced", details: {} },
          { organizationId: theirs.org.id, leadId: theirs.lead.id, reason: "missing_phone", details: {} },
          { organizationId: unassigned.org.id, leadId: unassigned.lead.id, reason: "email_bounced", details: {} },
          { organizationId: trashed.org.id, leadId: trashed.lead.id, reason: "removal_failed", details: {} },
          // An organization only, or nothing at all: this helper tells nobody (an unmatched call's
          // agent is told by `notifyUnmatchedCallInTx`, from the webhook: see the next describe).
          { organizationId: theirs.org.id, leadId: null, reason: "possible_duplicate", details: {} },
          { reason: "csv_row_invalid", details: {} },
        ],
        labelActor("Instantly"),
      ),
    );
    expect(result.ids).toHaveLength(6);
    expect(result.notified).toEqual([rep.id]);
    const rows = await rowsFor(rep.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.kind === "review_item" && r.leadId === theirs.lead.id && r.actorLabel === "Instantly" && r.actorId === null)).toBe(
      true,
    );
    expect(rows.map((r) => r.reviewItemId).sort()).toEqual(result.ids.slice(0, 2).sort());
    expect(await db().select().from(notifications).where(eq(notifications.leadId, unassigned.lead.id))).toHaveLength(0);
  });

  it("the record's Edit giving a lead a do-not-call lead's phone tells its rep (who did it: the editor)", async () => {
    const rep = await makeUser("edited");
    const number = phone();
    await makeLead(null, { phone: number, doNotCall: true });
    const { org, lead } = await makeLead(rep.id);
    const { notified } = await capture(() => updateOrganizationDetails(org.id, { phone: number }));
    expect(notified).toEqual([rep.id]);
    const [row] = await rowsFor(rep.id);
    expect(row).toMatchObject({ kind: "review_item", leadId: lead.id, actorId: admin.id });
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.id, row.reviewItemId!));
    expect(item.reason).toBe("dnc_phone");
  });

  it("a JustCall \"Wrong / Bad Number\" tells the lead's rep, from JustCall", async () => {
    const rep = await makeUser("called");
    const number = phone();
    const { lead } = await makeLead(rep.id, { phone: number });
    const id = 7_700_000 + n;
    await deliver(callCompletedBody(URL_, { id, contactNumber: `1${number}`, agentEmail: rep.email, direction: "Outgoing" }));
    const { notified } = await capture(() => deliver(callUpdatedBody(URL_, { id, disposition: "ProperlyPR Sales: Wrong / Bad Number" })));
    expect(notified).toEqual([rep.id]);
    const rows = await rowsFor(rep.id);
    expect(rows).toEqual([expect.objectContaining({ kind: "review_item", leadId: lead.id, actorId: null, actorLabel: "JustCall" })]);
    session.user = rep;
    const list = await loadLeadNotifications(db(), rep);
    expect(list.items[0]).toMatchObject({ kind: "review_item", reviewReason: "wrong_number", actorName: "JustCall", canOpen: true });
  });
});

// --- Rules 2, 3 and 5: the bell, read state and privacy --------------------------------

describe("the bell's notifications (rules 2 and 3)", () => {
  it("come with the bell's summary, newest first, with who did it; the badge adds the unread ones to the task count", async () => {
    const rep = await makeUser("summary");
    const first = await makeLead(null, { name: `Notify First ${++n}` });
    const second = await makeLead(null, { name: `Notify Second ${++n}` });
    await assignRep([first.lead.id], rep.id);
    await assignRep([second.lead.id], rep.id);
    const summary = await loadNotificationSummary(db(), rep);
    expect(summary.notifications.unread).toBe(2);
    expect(summary.notifications.items.map((i) => i.leadId)).toEqual([second.lead.id, first.lead.id]);
    expect(summary.notifications.items[0]).toMatchObject({
      kind: "lead_assigned",
      read: false,
      leadName: second.org.name,
      canOpen: true,
      blocked: null,
      actorName: "Waleed",
    });
    expect(summary.counts.total).toBe(0);
    expect(badgeCount(summary)).toBe(2);
  });

  it("a lead the rep can no longer see still shows, and says why: now another rep's, or in Trash", async () => {
    const rep = await makeUser("blocked");
    const other = await makeUser("other");
    const moved = await makeLead(null);
    const binned = await makeLead(null);
    await assignRep([moved.lead.id, binned.lead.id], rep.id);
    await assignRep([moved.lead.id], other.id);
    await trashOrganization(binned.org.id);
    const list = await loadLeadNotifications(db(), rep);
    const byLead = new Map(list.items.map((i) => [i.leadId, i]));
    expect(byLead.get(moved.lead.id)).toMatchObject({ canOpen: false, blocked: "another_rep", leadName: moved.org.name });
    expect(byLead.get(binned.lead.id)).toMatchObject({ canOpen: false, blocked: "trash" });
    expect(list.unread).toBe(2);
  });

  it("opening one marks it read for that person only, tells their other screens, and changes nothing else", async () => {
    const rep = await makeUser("reader");
    const second = await makeUser("second");
    const a = await makeLead(null);
    const b = await makeLead(null);
    await assignRep([a.lead.id, b.lead.id], rep.id);
    await assignRep([b.lead.id], second.id);
    const [mine] = (await rowsFor(rep.id)).filter((r) => r.leadId === a.lead.id);

    session.user = rep;
    const { notified, events } = await capture(() => markNotificationRead(mine.id));
    expect(notified).toEqual([rep.id]);
    expect(events).toEqual([]);
    const list = await loadLeadNotifications(db(), rep);
    expect(list.unread).toBe(1);
    expect(list.items.find((i) => i.id === mine.id)?.read).toBe(true);
    // Someone else's notifications are as they were.
    expect((await loadLeadNotifications(db(), second)).unread).toBe(1);

    // Already read: nothing more to tell.
    expect((await capture(() => markNotificationRead(mine.id))).notified).toEqual([]);

    // Mark all read: the rest of theirs, nobody else's.
    const all = await capture(() => markAllNotificationsRead());
    expect(all.result).toBe(1);
    expect(all.notified).toEqual([rep.id]);
    expect((await loadLeadNotifications(db(), rep)).unread).toBe(0);
    expect((await loadLeadNotifications(db(), second)).unread).toBe(1);
  });
});

describe("a JustCall call they made or took that matched no lead (rule 1(b) as rewritten, rule 8)", () => {
  /** A completed call from JustCall's webhook; returns the stored call and its Review item (if any). */
  async function callOut(agentEmail: string, number: string, extra: Partial<Parameters<typeof callCompletedBody>[1]> = {}) {
    const id = 7_900_000 + ++n;
    const delivered = await capture(() =>
      deliver(callCompletedBody(URL_, { id, contactNumber: `1${number}`, agentEmail, direction: "Outgoing", ...extra })),
    );
    const [call] = await db().select().from(calls).where(eq(calls.justcallCallId, String(id)));
    const [item] = await db().select().from(reviewItems).where(sql`${reviewItems.details} ->> 'callId' = ${call.id}`);
    return { id, call, item, notified: delivered.notified };
  }

  it("matched no lead: tells the rep who made it, from JustCall; the row has no lead, names the call and opens its Review item", async () => {
    const rep = await makeUser("stray");
    const number = phone();
    const { call, item, notified } = await callOut(rep.email, number);
    expect(call.agentUserId).toBe(rep.id);
    expect(item.reason).toBe("unmatched_call");
    expect(notified).toEqual([rep.id]);
    expect(await rowsFor(rep.id)).toEqual([
      expect.objectContaining({ kind: "review_item", leadId: null, reviewItemId: item.id, actorId: null, actorLabel: "JustCall", readAt: null }),
    ]);

    const list = await loadLeadNotifications(db(), rep);
    expect(list.unread).toBe(1);
    const [row] = list.items;
    expect(row).toMatchObject({
      kind: "review_item",
      leadId: null,
      leadName: null,
      reviewReason: "unmatched_call",
      actorName: "JustCall",
      canOpen: true,
      blocked: null,
      call: {
        label: `Your call to (${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)}`,
        reviewHref: `/review?reason=unmatched_call#review-item-${item.id}`,
      },
    });
    expect(notificationTitle(row)).toBe("Review item: Call that matched no lead");
    expect(notificationSubject(row)).toBe(row.call!.label);
    // The badge counts it; the bell feed doesn't watch a lead for it.
    const summary = await loadNotificationSummary(db(), rep);
    expect(badgeCount(summary)).toBe(1);

    // Read like any other, for that person only; an admin can't read it for them.
    session.user = admin;
    await expect(markNotificationRead(row.id)).rejects.toBeInstanceOf(NotFoundError);
    session.user = rep;
    expect((await capture(() => markNotificationRead(row.id))).notified).toEqual([rep.id]);
    expect((await loadLeadNotifications(db(), rep)).items[0].read).toBe(true);
    // Admins sort such calls out too, but only the call's own rep is notified.
    expect((await loadLeadNotifications(db(), admin)).items.some((i) => i.id === row.id)).toBe(false);
  });

  it("matched several leads: tells the rep who made it too", async () => {
    const rep = await makeUser("multi");
    const number = phone();
    await makeLead(null, { phone: number });
    await makeLead(null, { phone: number });
    const { item, notified } = await callOut(rep.email, number);
    expect(item.reason).toBe("multi_match_call");
    expect(notified).toEqual([rep.id]);
    const [row] = (await loadLeadNotifications(db(), rep)).items;
    expect(row).toMatchObject({ leadId: null, reviewReason: "multi_match_call", call: { reviewHref: `/review?reason=multi_match_call#review-item-${item.id}` } });
    expect(notificationTitle(row)).toBe("Review item: Call that matched several leads");
  });

  it("an agent who isn't a CRM user, a missed call (no Review item) and the same call again notify nobody", async () => {
    const before = (await db().select().from(notifications)).length;
    const stranger = await callOut("not.in.the.crm@properlypr.com", phone());
    expect(stranger.call.agentUserId).toBeNull();
    expect(stranger.item.reason).toBe("unmatched_call");
    expect(stranger.notified).toEqual([]);

    const rep = await makeUser("missed");
    const missed = await callOut(rep.email, phone(), { direction: "Incoming", callType: "missed", duration: 0, recording: "" });
    expect(missed.item).toBeUndefined();
    expect(missed.notified).toEqual([]);

    // The same call again (JustCall resends, or sends its later events): matched once, so no second item or notification.
    const once = await callOut(rep.email, phone());
    expect(once.notified).toEqual([rep.id]);
    const again = await capture(() =>
      deliver(callCompletedBody(URL_, { id: once.id, contactNumber: `1${phone()}`, agentEmail: rep.email, direction: "Outgoing" })),
    );
    expect(again.notified).toEqual([]);
    expect(await rowsFor(rep.id)).toHaveLength(1);
    expect((await db().select().from(notifications)).length).toBe(before + 1);
  });

  it("an Instantly reply that matched no lead notifies nobody", async () => {
    const fake = createFakeInstantly();
    setInstantlyClientForTests(() => fake);
    vi.stubEnv("AUTH_URL", "https://crm.example.com");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("No network in unit tests");
      }),
    );
    try {
      session.user = admin;
      await connectInstantlyWebhooks();
      const secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
      const email = `nobody${++n}@example.org`;
      const text = JSON.stringify({
        timestamp: new Date().toISOString(),
        event_type: "reply_received",
        workspace: "11111111-1111-1111-1111-111111111111",
        campaign_id: "22222222-2222-2222-2222-222222222222",
        campaign_name: "Spring outreach",
        lead_email: email,
        reply_text: "Who is this?",
      });
      const before = (await db().select().from(notifications)).length;
      const { result, notified } = await capture(() =>
        handleInstantlyWebhook(
          { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: Buffer.byteLength(text) },
          { db: async () => db(), log: { warn: () => {}, error: () => {} }, client: () => fake, sleep: async () => {} },
        ),
      );
      expect(result.body).toMatchObject({ outcome: "processed" });
      const items = await db().select().from(reviewItems).where(sql`${reviewItems.details} ->> 'email' = ${email}`);
      expect(items.map((i) => i.reason)).toEqual(["instantly_unmatched"]);
      expect(notified).toEqual([]);
      expect((await db().select().from(notifications)).length).toBe(before);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("privacy (rule 5): a person's own notifications only, admins included", () => {
  it("an admin's bell has their own notifications, not a rep's; an admin can't mark a rep's read", async () => {
    const rep = await makeUser("private");
    const { lead } = await makeLead(null);
    await assignRep([lead.id], rep.id);
    const [theirs] = await rowsFor(rep.id);

    expect((await loadLeadNotifications(db(), admin)).items.some((i) => i.id === theirs.id)).toBe(false);
    expect((await loadNotificationSummary(db(), admin)).notifications.items.some((i) => i.id === theirs.id)).toBe(false);

    session.user = admin;
    await expect(markNotificationRead(theirs.id)).rejects.toBeInstanceOf(NotFoundError);
    await markAllNotificationsRead();
    const [still] = await db().select().from(notifications).where(eq(notifications.id, theirs.id));
    expect(still.readAt).toBeNull();

    // Another rep can't either; junk ids are refused; nobody signed in is sent to sign in.
    const nosy = await makeUser("nosy");
    session.user = nosy;
    await expect(markNotificationRead(theirs.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(markNotificationRead("not-a-uuid")).rejects.toBeInstanceOf(NotFoundError);
    await expect(markNotificationRead(42)).rejects.toBeInstanceOf(NotFoundError);
    session.user = null;
    await expect(markNotificationRead(theirs.id)).rejects.toThrow("NEXT_REDIRECT");
    await expect(markAllNotificationsRead()).rejects.toThrow("NEXT_REDIRECT");
    expect((await db().select().from(notifications).where(and(eq(notifications.id, theirs.id))))[0].readAt).toBeNull();

    // An admin's own: given a lead by another admin, they see it.
    const otherAdmin = await makeUser("boss", { role: "admin" });
    const forAdmin = await makeLead(null);
    session.user = otherAdmin;
    await assignRep([forAdmin.lead.id], admin.id);
    const adminList = await loadLeadNotifications(db(), admin);
    expect(adminList.items.map((i) => i.leadId)).toEqual([forAdmin.lead.id]);
    expect(adminList.items[0].actorName).toBe(otherAdmin.name);
  });

  it("the live event names users only, and no browser receives it", async () => {
    const rep = await makeUser("event");
    const [event] = publishNotificationsChanged([rep.id, rep.id, null, undefined]);
    expect(event).toMatchObject({ type: "notification.changed", userIds: [rep.id] });
    expect(eventForViewer(event, { id: rep.id, role: "rep" })).toBeNull();
    expect(eventForViewer(event, { id: admin.id, role: "admin" })).toBeNull();
    expect(touchesTaskSummary(event, rep.id, new Set())).toBe(true);
    expect(touchesTaskSummary(event, admin.id, new Set())).toBe(false);
    expect(publishNotificationsChanged([])).toEqual([]);
  });
});

// --- Rule 3: live -----------------------------------------------------------------------

describe("live: a new or read notification re-sends the bell on the person's stream (rule 3)", () => {
  it("the stream's bell feed recounts for notification.changed naming the viewer, and for a change to a lead a notification names", async () => {
    const summary = (unread: number, leadId: string): NotificationSummary => ({
      at: new Date().toISOString(),
      day: "2026-12-24",
      counts: { overdue: 0, dueToday: 0, assigned: 0, total: 0 },
      items: [],
      notifications: {
        unread,
        items: [
          {
            kind: "lead_assigned",
            id: "n1",
            at: new Date().toISOString(),
            read: unread === 0,
            leadId,
            leadName: "Org",
            call: null,
            canOpen: true,
            blocked: null,
            actorName: "Waleed",
            reviewReason: null,
          },
        ],
      },
    });
    const sent: string[] = [];
    let unread = 1;
    const load = vi.fn(async () => summary(unread, "lead-n"));
    const feed = createBellFeed({ viewerId: () => "me", load, send: (t) => sent.push(t) });
    await feed.first();
    feed.onEvent({ type: "notification.changed", id: "x", userIds: ["someone-else"] });
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(1);
    unread = 0;
    feed.onEvent({ type: "notification.changed", id: "y", userIds: ["someone-else", "me"] });
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sent[0].split("\ndata: ")[1])).toMatchObject({ type: "tasks.summary", summary: { notifications: { unread: 0 } } });
    // The lead a notification names went to Trash or another rep: its row changes, so the bell recounts.
    feed.onEvent({ type: "lead.changed", id: "z", lead: { id: "lead-n" }, change: {}, previousAssignedRepId: null } as unknown as WorkspaceEvent);
    await feed.idle();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("crosses server instances with user ids only, at most 50 per event", async () => {
    const ids = Array.from({ length: MAX_NOTIFIED_USERS + 3 }, () => crypto.randomUUID());
    const published: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => published.push(e));
    try {
      publishNotificationsChanged(ids);
    } finally {
      stop();
    }
    expect(published.map((e) => (e.type === "notification.changed" ? e.userIds.length : 0))).toEqual([MAX_NOTIFIED_USERS, 3]);

    const event = { type: "notification.changed" as const, id: "e1", userIds: ids.slice(0, MAX_NOTIFIED_USERS) };
    const envelope = toEnvelope(event, "instance-a");
    const payload = encodeEnvelope(envelope);
    expect(Buffer.byteLength(payload)).toBeLessThan(8000);
    expect(decodeEnvelope(payload)).toEqual({ v: 1, type: "notification.changed", id: "e1", origin: "instance-a", userIds: event.userIds });
    expect(decodeEnvelope(JSON.stringify({ ...envelope, userIds: ["nope"] }))).toBeNull();
    expect(decodeEnvelope(JSON.stringify({ ...envelope, userIds: ids }))).toBeNull();
    expect(await rehydrateEvent(db(), envelope)).toEqual(event);
  });
});

describe("in-app only (rule 4)", () => {
  it("the notifications module sends nothing anywhere: no fetch, mail, SMS or push", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    for (const file of ["src/server/notifications.ts", "src/lib/notifications.ts", "src/app/actions/notifications.ts"]) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/\bfetch\(|gmail|sendEmail|sms|twilio|webpush|PushManager|Notification\(|serviceWorker/i);
    }
    // Who the bell's rows name, nothing more: the module's only actor helpers.
    expect(personActor("u")).toEqual({ actorId: "u", actorLabel: null });
    expect(labelActor("JustCall")).toEqual({ actorId: null, actorLabel: "JustCall" });
  });
});
