import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { importBatches, leadStatusHistory, leads, organizations } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import {
  eventForViewer,
  InProcessTransport,
  publishUsersChanged,
  setEventTransport,
  type LeadChangeEvent,
  type LeadsImportedEvent,
  type WorkspaceEvent,
} from "@/server/events";
import { NOTIFY_PAYLOAD_LIMIT, PostgresTransport, type Envelope } from "@/server/events-postgres";
import { importOrganizations } from "@/server/imports";
import { assignRep, changeLeadStatus, claimLead } from "@/server/leads";
import { rehydrateEvent } from "@/server/live-transport";
import { restoreOrganization, trashOrganization } from "@/server/trash";
import { FakePostgres, tick } from "../helpers/fake-pg";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 1.10: live updates across two server instances. The app's real server
 * functions publish through instance A's PostgresTransport; instance B gets
 * only the NOTIFY envelope (through a fake Postgres, see helpers/fake-pg.ts)
 * and rebuilds each event from the database (PGlite here) with
 * `rehydrateEvent`. B's screens must see exactly what A's see: the same event,
 * and the same answer from `eventForViewer` for every person.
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

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;

const pg = new FakePostgres();
const atA: WorkspaceEvent[] = [];
const atB: WorkspaceEvent[] = [];
let a: PostgresTransport;
let b: PostgresTransport;

function instance(instanceId: string, into: WorkspaceEvent[]): PostgresTransport {
  const transport = new PostgresTransport({
    instanceId,
    createClient: pg.createClient,
    notify: (channel, payload) => pg.notify(channel, payload),
    rehydrate: (envelope) => rehydrateEvent(db(), envelope),
    log: { info: () => {}, warn: () => {}, error: console.error },
  });
  transport.subscribe((e) => into.push(e));
  transport.start();
  return transport;
}

async function settle(): Promise<void> {
  await tick();
  await a.settled();
  await b.settled();
}

/** What every kind of viewer's stream would send, on one instance. */
function asSeenBy(event: WorkspaceEvent) {
  return [admin, sehar, eman].map((u) => eventForViewer(event, { id: u.id, role: u.role }));
}

/** Runs a change on instance A; B must end up with the identical event. */
async function crossInstances<T extends WorkspaceEvent["type"]>(type: T, run: () => Promise<unknown>) {
  atA.length = 0;
  atB.length = 0;
  pg.sent.length = 0;
  await run();
  await settle();
  const sent = atA.filter((e) => e.type === type) as Extract<WorkspaceEvent, { type: T }>[];
  expect(sent.length).toBeGreaterThan(0);
  expect(atB).toEqual(atA);
  for (const event of atA) expect(asSeenBy(atB.find((e) => e.id === event.id)!)).toEqual(asSeenBy(event));
  // Each envelope is small: ids only.
  for (const { payload } of pg.sent) expect(Buffer.byteLength(payload)).toBeLessThan(400);
  return sent;
}

async function leadOf(repId: string | null) {
  const [row] = await db()
    .select({ id: leads.id, status: leads.status, organizationId: leads.organizationId })
    .from(leads)
    .where(
      and(
        repId ? eq(leads.assignedRepId, repId) : isNull(leads.assignedRepId),
        eq(leads.doNotCall, false),
        isNull(leads.deletedAt),
      ),
    )
    .limit(1);
  return row;
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  a = instance("instance-a", atA);
  b = instance("instance-b", atB);
  await tick();
  expect([a.state, b.state]).toEqual(["listening", "listening"]);
  // The app's publish functions go through instance A.
  setEventTransport(a);
});

afterAll(async () => {
  setEventTransport(new InProcessTransport());
  await a.close();
  await b.close();
});

beforeEach(() => {
  session.user = admin;
});

describe("a change made on one instance reaches the other's screens (done rule 1)", () => {
  it("a status change with a long note: the lead and the change are re-read, the note comes through whole", async () => {
    const lead = await leadOf(sehar.id);
    const note = `${"Called twice, \"left\" a message.\n".repeat(60)}é`.slice(0, 2000);
    const target = lead.status === "interested" ? "voicemail" : "interested";
    const [event] = await crossInstances("lead.changed", () => changeLeadStatus(lead.id, target, note));
    expect(event).toMatchObject({ lead: { id: lead.id, status: target }, change: { note, actorName: "Waleed" } });
    expect(asSeenBy(event).map((e) => e?.type)).toEqual(["lead.changed", "lead.changed", undefined]);
  });

  it("a rep losing a lead (assigned to someone else) is told to hide it on the other instance too", async () => {
    const lead = await leadOf(eman.id);
    const [event] = await crossInstances("lead.changed", () => assignRep([lead.id], sehar.id));
    expect(event.previousAssignedRepId).toBe(eman.id);
    expect(eventForViewer(atB[0], { id: eman.id, role: "rep" })).toMatchObject({ type: "lead.hidden", leadId: lead.id });
  });

  it("claiming an unassigned lead hides it from the other reps", async () => {
    session.user = sehar;
    const lead = await leadOf(null);
    await crossInstances("lead.changed", () => claimLead(lead.id));
    expect(eventForViewer(atB[0], { id: eman.id, role: "rep" })).toMatchObject({ type: "lead.hidden", leadId: lead.id });
  });

  it("moving to Trash and restoring: the trashed lead is re-read although deleted", async () => {
    const lead = await leadOf(sehar.id);
    const [trashed] = await crossInstances("lead.changed", () => trashOrganization(lead.organizationId));
    expect(trashed.trashed).toBe(true);
    expect(eventForViewer(atB[0], { id: sehar.id, role: "rep" })).toMatchObject({ type: "lead.hidden", reason: "trashed" });

    const [restored] = await crossInstances("lead.changed", () => restoreOrganization(lead.organizationId));
    expect(restored.trashed).toBeUndefined();
    expect(eventForViewer(atB[0], { id: sehar.id, role: "rep" })).toMatchObject({ type: "lead.changed" });
  });

  it("an import: the reassigned leads are stored on the batch and re-read, never sent", async () => {
    const name = `Live import ${crypto.randomUUID()}`;
    const csv = (rows: Record<string, string>[]) => toCsv(ORGANIZATION_CSV_COLUMNS, rows.map((r) => ORGANIZATION_CSV_COLUMNS.map((c) => r[c] ?? "")));
    await importOrganizations({ fileName: "first.csv", text: csv([{ Organization: name, EIN: "912345678", Phone: "2015559876" }]) });
    await settle();
    const [{ id: leadId }] = await db()
      .select({ id: leads.id })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(organizations.name, name));

    const [event] = await crossInstances("leads.imported", () =>
      importOrganizations({ fileName: "second.csv", text: csv([{ Organization: name, EIN: "912345678", "Assigned rep": "Sehar" }]) }),
    );
    expect(event.reassigned).toEqual([{ leadId, assignedRepId: sehar.id, previousAssignedRepId: null }]);
    const [batch] = await db().select().from(importBatches).where(eq(importBatches.id, event.batchId));
    expect(batch.reassigned).toEqual(event.reassigned);
    expect(pg.sent.map((s) => s.payload).join("")).not.toContain(leadId);
    expect(eventForViewer(atB[0], { id: eman.id, role: "rep" })).toMatchObject({ hiddenLeadIds: [leadId] });
  });

  it("an import that reassigns nothing stores an empty list", async () => {
    const [event] = await crossInstances("leads.imported", () =>
      importOrganizations({
        fileName: "new.csv",
        text: toCsv(ORGANIZATION_CSV_COLUMNS, [ORGANIZATION_CSV_COLUMNS.map((c) => (c === "Organization" ? `Brand new ${crypto.randomUUID()}` : ""))]),
      }),
    );
    expect(event.reassigned).toEqual([]);
  });

  it("user management events cross too", async () => {
    await crossInstances("users.changed", async () => publishUsersChanged({ pendingCount: 3, subjectId: sehar.id }));
  });
});

describe("rehydrateEvent", () => {
  const unknown = "99999999-9999-4999-8999-999999999999";
  const base = { v: 1 as const, id: "evt", origin: "elsewhere" };

  it("drops what it can't rebuild: an unknown lead, timeline entry or batch", async () => {
    const lead = await leadOf(sehar.id);
    const [entry] = await db().select({ id: leadStatusHistory.id }).from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id)).limit(1);
    const changed = (patch: Partial<Extract<Envelope, { type: "lead.changed" }>>): Envelope => ({
      ...base,
      type: "lead.changed",
      leadId: lead.id,
      changeId: entry.id,
      previousAssignedRepId: null,
      ...patch,
    });
    expect(await rehydrateEvent(db(), changed({}))).toMatchObject({ lead: { id: lead.id }, change: { id: entry.id } });
    expect(await rehydrateEvent(db(), changed({ leadId: unknown }))).toBeNull();
    expect(await rehydrateEvent(db(), changed({ changeId: unknown }))).toBeNull();
    // A timeline entry of another lead is not this lead's change.
    const other = await leadOf(eman.id);
    expect(await rehydrateEvent(db(), changed({ leadId: other.id }))).toBeNull();
    expect(await rehydrateEvent(db(), { ...base, type: "leads.imported", batchId: unknown })).toBeNull();
  });

  it("a change to a lead that has since gone to Trash is dropped (the Trash event follows); the Trash event itself reads it", async () => {
    const lead = await leadOf(sehar.id);
    const [entry] = await db().select({ id: leadStatusHistory.id }).from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id)).limit(1);
    const envelope: Envelope = { ...base, type: "lead.changed", leadId: lead.id, changeId: entry.id, previousAssignedRepId: null };
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, lead.id));
    try {
      expect(await rehydrateEvent(db(), envelope)).toBeNull();
      const trashed = (await rehydrateEvent(db(), { ...envelope, trashed: true })) as LeadChangeEvent;
      expect(trashed).toMatchObject({ trashed: true, lead: { id: lead.id } });
    } finally {
      await db().update(leads).set({ deletedAt: null }).where(eq(leads.id, lead.id));
    }
  });

  it("an import made before batches stored their reassignments reads as none", async () => {
    const [batch] = await db().insert(importBatches).values({ fileName: "old.csv" }).returning();
    expect(batch.reassigned).toEqual([]);
    const event = (await rehydrateEvent(db(), { ...base, type: "leads.imported", batchId: batch.id })) as LeadsImportedEvent;
    expect(event).toEqual({ type: "leads.imported", id: "evt", batchId: batch.id, reassigned: [] });
  });

  it("a 5,000-lead import's reassignments would never fit in a NOTIFY payload, which is why they are re-read", () => {
    const list = Array.from({ length: 5_000 }, () => ({ leadId: crypto.randomUUID(), assignedRepId: sehar.id, previousAssignedRepId: null }));
    expect(Buffer.byteLength(JSON.stringify(list))).toBeGreaterThan(NOTIFY_PAYLOAD_LIMIT);
  });
});
