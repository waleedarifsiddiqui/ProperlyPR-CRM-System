import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leadTracks, leads, organizations, tasks } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import type { LeadStatus } from "@/lib/status-values";
import { addDays, easternDate } from "@/lib/time";
import { importOrganizations } from "@/server/imports";
import { handleInstantlyWebhook, resetInstantlyLimits } from "@/server/instantly";
import { connectInstantlyWebhooks, setInstantlyClientForTests } from "@/server/instantly-settings";
import { bulkChangeLeadStatus, changeLeadStatus, changeLeadStatusReporting } from "@/server/leads";
import { createFakeInstantly, type FakeInstantly } from "../helpers/fake-instantly";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 3.7e (done rule docs/done/follow-up.md 1a): a status change made by a
 * person anywhere in the CRM is that person's log of the outcome, note or
 * not, so it starts, advances, replaces or stops the follow-up exactly as a
 * status change with a note does. The record's and slide-over's box
 * (`changeLeadStatus`, which the board's Move to uses too) and a list's bulk
 * change (`bulkChangeLeadStatus`) log it; Undo, an import and Instantly don't.
 * Rule 1b (the Status select opens the box) is a screen rule:
 * tests/e2e/follow-up-status-log.spec.ts.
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
const silent = { warn: () => {}, error: () => {} };

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let fake: FakeInstantly;
let secret: string;
let n = 0;

async function makeLead(values: Partial<typeof leads.$inferInsert> = {}) {
  n++;
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Status log test ${n} ${Math.random().toString(36).slice(2, 8)}`, assignedRepId: sehar.id })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      assignedRepId: sehar.id,
      phone: `917555${String(1000 + n).padStart(4, "0")}`,
      workingEmail: `pat.${n}.${Math.random().toString(36).slice(2, 8)}@example.org`,
      emailAllowed: "yes",
      status: "new",
      ...values,
    })
    .returning();
  return lead;
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}
async function tracksOf(leadId: string) {
  return db().select().from(leadTracks).where(eq(leadTracks.leadId, leadId)).orderBy(asc(leadTracks.createdAt));
}
async function active(leadId: string) {
  const [track] = await db()
    .select()
    .from(leadTracks)
    .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active")));
  return track;
}
async function stepsOf(leadId: string) {
  return db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.createdAt));
}
async function openSteps(leadId: string) {
  return (await stepsOf(leadId)).filter((t) => t.status === "open" && t.trackId !== null);
}
async function rowsOf(leadId: string) {
  return db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, leadId)).orderBy(asc(leadStatusHistory.createdAt));
}
/** Makes the open step due yesterday, so the next missed call is that step's outcome. */
async function stepDayCame(leadId: string) {
  const [step] = await openSteps(leadId);
  await db()
    .update(tasks)
    .set({ dueAt: new Date(Date.now() - 24 * 3600_000) })
    .where(eq(tasks.id, step.id));
  return step;
}
const today = () => easternDate(new Date());

let clock = Date.parse("2026-12-31T15:00:00Z");
async function deliverInstantly(eventType: string, email: string) {
  clock += 1_000;
  const text = JSON.stringify({
    timestamp: new Date(clock).toISOString(),
    event_type: eventType,
    workspace: "11111111-1111-1111-1111-111111111111",
    campaign_id: "22222222-2222-2222-2222-222222222222",
    campaign_name: "Spring outreach",
    lead_email: email,
  });
  return handleInstantlyWebhook(
    { body: text, headers: new Headers({ authorization: `Bearer ${secret}` }), bodyBytes: Buffer.byteLength(text) },
    { db: async () => db(), log: silent, client: () => fake, sleep: async () => {} },
  );
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  // Instantly's connection, made through Settings → Instantly as an admin would (as instantly.test.ts does).
  fake = createFakeInstantly();
  setInstantlyClientForTests(() => fake);
  vi.stubEnv("AUTH_URL", "https://crm.example.com");
  session.user = admin;
  await connectInstantlyWebhooks();
  secret = fake.webhooks[0].headers.Authorization.replace(/^Bearer /, "");
});

beforeEach(() => {
  session.db = db();
  session.user = sehar;
  resetInstantlyLimits();
  vi.stubEnv("AUTH_URL", "https://crm.example.com");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("No network in unit tests");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a person's status change with no note logs the outcome (rule 1a)", () => {
  const starts: [LeadStatus, string, string | null, LeadStatus][] = [
    ["no_answer", "no_answer", null, "no_answer"],
    ["voicemail", "no_answer", null, "voicemail"],
    ["callback_requested", "callback", null, "callback_requested"],
    ["email_requested", "email", null, "email_requested"],
    ["nurture", "nurture", null, "nurture"],
    // Not interested goes to Nurture with a first check-in after 90 days (rule 1).
    ["not_interested", "nurture", "after_not_interested", "nurture"],
    ["meeting_booked", "meeting", null, "meeting_booked"],
    ["missed_meeting", "missed_meeting", null, "missed_meeting"],
  ];

  it.each(starts)("%s starts its track (%s) with no note: the person's row, the CRM's row and the first step", async (status, kind, variant, endsAs) => {
    const lead = await makeLead();
    const result = await changeLeadStatusReporting(lead.id, status);
    // The follow-up changed, so the status toast offers no Undo.
    expect(result.followUpChanged).toBe(true);
    expect((await leadRow(lead.id)).status).toBe(endsAs);
    expect(await active(lead.id)).toMatchObject({ kind, variant, startedById: sehar.id });
    const rows = await rowsOf(lead.id);
    // The person's own row names the status, with no note.
    expect(rows.find((r) => r.kind === "status_change" && r.source === "manual")).toMatchObject({
      fromStatus: "new",
      toStatus: status,
      note: null,
      changedById: sehar.id,
      // Marked as the logged outcome (the Nurture page's last contact reads it).
      logsOutcome: true,
    });
    expect(rows.some((r) => r.kind === "track_started" && r.source === "crm")).toBe(true);
    const open = await openSteps(lead.id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ ownerId: sehar.id, trackId: (await active(lead.id)).id, trackStep: 0 });
  });

  it("advances the track: a missed call on the step's day, no note, is the step's outcome", async () => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    const first = await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "voicemail");
    expect((await stepsOf(lead.id)).find((s) => s.id === first.id)).toMatchObject({ status: "done", completedById: sehar.id });
    const [second] = await openSteps(lead.id);
    expect(second).toMatchObject({ title: "No answer: Day 6 call, new time of day", trackStep: 1 });
    expect(easternDate(second.dueAt)).toBe(addDays(today(), 5));
  });

  it("replaces the track: another outcome with no note starts its own", async () => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    const [old] = await openSteps(lead.id);
    await changeLeadStatus(lead.id, "email_requested");
    expect((await tracksOf(lead.id)).map((t) => [t.kind, t.status])).toEqual([
      ["no_answer", "replaced"],
      ["email", "active"],
    ]);
    expect((await stepsOf(lead.id)).find((s) => s.id === old.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_replaced" });
  });

  it("Meeting booked with no note replaces the running track with its own instead of only stopping it", async () => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    await changeLeadStatus(lead.id, "meeting_booked");
    expect((await tracksOf(lead.id)).map((t) => [t.kind, t.status])).toEqual([
      ["no_answer", "replaced"],
      ["meeting", "active"],
    ]);
  });

  it.each(["interested", "closed_for_now", "do_not_call"] as const)("%s with no note stops the track and cancels its open step", async (status) => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    const [step] = await openSteps(lead.id);
    const result = await changeLeadStatusReporting(lead.id, status);
    expect(result.followUpChanged).toBe(true);
    expect((await tracksOf(lead.id)).map((t) => t.status)).toEqual(["stopped"]);
    expect((await stepsOf(lead.id)).find((s) => s.id === step.id)).toMatchObject({ status: "cancelled", cancelReason: "follow_up_stopped" });
    expect(await openSteps(lead.id)).toHaveLength(0);
    expect(await active(lead.id)).toBeUndefined();
  });

  it.each(["not_connected", "requested_more_info", "new"] as const)(
    "%s (Gatekeeper and Wrong number land on Not connected) starts nothing and leaves a running track as it is",
    async (status) => {
      const fresh = await makeLead({ status: status === "new" ? "requested_more_info" : "new" });
      expect((await changeLeadStatusReporting(fresh.id, status)).followUpChanged).toBe(false);
      expect(await tracksOf(fresh.id)).toHaveLength(0);

      const running = await makeLead();
      await changeLeadStatus(running.id, "no_answer");
      const [step] = await openSteps(running.id);
      await changeLeadStatus(running.id, status);
      expect(await active(running.id)).toMatchObject({ kind: "no_answer" });
      expect((await openSteps(running.id)).map((s) => s.id)).toEqual([step.id]);
    },
  );

  it("an outcome logged again from the box with no note writes its row and counts as the step's try", async () => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    const [step] = await openSteps(lead.id);
    // Before the step's day: one more row, the same single step.
    await changeLeadStatus(lead.id, "no_answer");
    const again = (await rowsOf(lead.id)).filter((r) => r.kind === "status_change" && r.source === "manual");
    expect(again.at(-1)).toMatchObject({ fromStatus: "no_answer", toStatus: "no_answer", note: null });
    expect((await openSteps(lead.id)).map((s) => s.id)).toEqual([step.id]);
    // On the step's day it is the step's outcome.
    await stepDayCame(lead.id);
    await changeLeadStatus(lead.id, "no_answer");
    expect((await stepsOf(lead.id)).find((s) => s.id === step.id)?.status).toBe("done");
    expect((await openSteps(lead.id))[0]).toMatchObject({ trackStep: 1 });
  });

  it("a status it already has that isn't an outcome, with no note, writes nothing", async () => {
    const lead = await makeLead({ status: "interested" });
    const before = (await rowsOf(lead.id)).length;
    await changeLeadStatus(lead.id, "interested");
    expect(await rowsOf(lead.id)).toHaveLength(before);
    expect(await tracksOf(lead.id)).toHaveLength(0);
  });
});

describe("Undo puts the status back without logging an outcome", () => {
  it("No answer put back by Undo doesn't count as another try or start a track", async () => {
    const lead = await makeLead();
    await changeLeadStatus(lead.id, "no_answer");
    const [step] = await openSteps(lead.id);
    await stepDayCame(lead.id);
    // A neutral change keeps the track, so the toast offers Undo…
    expect((await changeLeadStatusReporting(lead.id, "requested_more_info")).followUpChanged).toBe(false);
    // …and Undo back to No answer, on the step's day, doesn't move the step on.
    const undone = await changeLeadStatusReporting(lead.id, "no_answer", null, null, null, { undo: true });
    expect(undone).toMatchObject({ followUpChanged: false, lead: { status: "no_answer" } });
    expect((await openSteps(lead.id)).map((s) => s.id)).toEqual([step.id]);
    expect(await tracksOf(lead.id)).toHaveLength(1);
    const undoRow = (await rowsOf(lead.id)).filter((r) => r.kind === "status_change" && r.source === "manual").at(-1);
    expect(undoRow).toMatchObject({ fromStatus: "requested_more_info", toStatus: "no_answer", logsOutcome: false });

    const quiet = await makeLead({ status: "voicemail" });
    await changeLeadStatus(quiet.id, "requested_more_info");
    await changeLeadStatus(quiet.id, "voicemail", null, null, null, { undo: true });
    expect((await leadRow(quiet.id)).status).toBe("voicemail");
    expect(await tracksOf(quiet.id)).toHaveLength(0);
  });
});

describe("a list's bulk change logs each lead's outcome", () => {
  it("starts, replaces and stops tracks; a lead already in the status is left as it is", async () => {
    const fresh = await makeLead();
    const onTrack = await makeLead();
    await changeLeadStatus(onTrack.id, "no_answer");
    const already = await makeLead();
    await changeLeadStatus(already.id, "nurture");
    const [check] = await openSteps(already.id);
    const alreadyRows = (await rowsOf(already.id)).length;

    const result = await bulkChangeLeadStatus([fresh.id, onTrack.id, already.id], "nurture");
    expect(result.refused).toEqual([]);
    expect(await active(fresh.id)).toMatchObject({ kind: "nurture", startedById: sehar.id });
    expect((await tracksOf(onTrack.id)).map((t) => [t.kind, t.status])).toEqual([
      ["no_answer", "replaced"],
      ["nurture", "active"],
    ]);
    // Already in Nurture: no row, the same check-in.
    expect(await rowsOf(already.id)).toHaveLength(alreadyRows);
    expect((await openSteps(already.id)).map((s) => s.id)).toEqual([check.id]);

    await bulkChangeLeadStatus([fresh.id, onTrack.id], "interested");
    expect((await tracksOf(fresh.id)).map((t) => t.status)).toEqual(["stopped"]);
    expect(await openSteps(onTrack.id)).toHaveLength(0);
  });

  it("Meeting booked in bulk starts each lead's Meeting booked follow-up", async () => {
    const a = await makeLead();
    const b = await makeLead();
    await changeLeadStatus(b.id, "callback_requested");
    await bulkChangeLeadStatus([a.id, b.id], "meeting_booked");
    expect(await active(a.id)).toMatchObject({ kind: "meeting" });
    expect((await tracksOf(b.id)).map((t) => [t.kind, t.status])).toEqual([
      ["callback", "replaced"],
      ["meeting", "active"],
    ]);
  });
});

describe("changes that aren't a person's log start nothing, as before", () => {
  it("an import: a new lead starts as New with no track, whatever the file's Status says", async () => {
    session.user = admin;
    const name = `Imported status log ${Math.random().toString(36).slice(2, 8)}`;
    const row: Partial<Record<(typeof ORGANIZATION_CSV_COLUMNS)[number], string>> = {
      Organization: name,
      Phone: "2015550199",
      "Assigned rep": "Sehar",
      Status: "No answer",
    };
    const text = toCsv(
      ORGANIZATION_CSV_COLUMNS,
      [ORGANIZATION_CSV_COLUMNS.map((c) => row[c] ?? "")],
    );
    await importOrganizations({ fileName: "status-log.csv", text });
    const [org] = await db().select().from(organizations).where(eq(organizations.name, name));
    const [lead] = await db().select().from(leads).where(eq(leads.organizationId, org.id));
    expect(lead.status).toBe("new");
    expect(await tracksOf(lead.id)).toHaveLength(0);
    expect((await rowsOf(lead.id)).every((r) => !r.logsOutcome)).toBe(true);
    expect(await stepsOf(lead.id)).toHaveLength(0);
  });

  it("Instantly: a reply moves the status but starts no track; its Meeting booked only stops the running one", async () => {
    const replied = await makeLead();
    await changeLeadStatus(replied.id, "no_answer");
    const [step] = await openSteps(replied.id);
    await deliverInstantly("reply_received", replied.workingEmail!);
    expect((await leadRow(replied.id)).status).toBe("email_requested");
    expect((await tracksOf(replied.id)).map((t) => [t.kind, t.status])).toEqual([["no_answer", "active"]]);
    expect((await openSteps(replied.id)).map((s) => s.id)).toEqual([step.id]);
    expect((await rowsOf(replied.id)).filter((r) => r.source === "instantly").every((r) => !r.logsOutcome)).toBe(true);

    const booked = await makeLead();
    await changeLeadStatus(booked.id, "no_answer");
    await deliverInstantly("lead_meeting_booked", booked.workingEmail!);
    expect((await leadRow(booked.id)).status).toBe("meeting_booked");
    expect((await tracksOf(booked.id)).map((t) => [t.kind, t.status])).toEqual([["no_answer", "stopped"]]);
    expect(await openSteps(booked.id)).toHaveLength(0);

    const untouched = await makeLead();
    await deliverInstantly("reply_received", untouched.workingEmail!);
    expect((await leadRow(untouched.id)).status).toBe("email_requested");
    expect(await tracksOf(untouched.id)).toHaveLength(0);
  });
});
