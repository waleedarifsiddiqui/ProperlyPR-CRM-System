import { desc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { EMPTY_QUERY, parseLeadQuery, type LeadQuery } from "@/lib/lead-query";
import {
  changedWorkFields,
  describeLeadWorkEdit,
  easternInputValue,
  leadWorkFormValues,
  parseLeadWorkEdit,
} from "@/lib/lead-work";
import type { LeadStatus } from "@/lib/status-values";
import { INTERESTED_STATUSES } from "@/lib/statuses";
import { easternInstant, formatLongDate } from "@/lib/time";
import { ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { canAssignReps, canClaimLead, canEditLeadWork, canEditOrganization } from "@/server/lead-access";
import {
  assignRep,
  changeLeadStatus,
  claimLead,
  exportLeadsCsv,
  getLead,
  listLeads,
  markLeadDoNotCall,
  updateLeadWork,
} from "@/server/leads";
import { getOrganizationRecord } from "@/server/organizations";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 1.6: the lead record. Editing the working fields (next step, due date,
 * agreed time, work tab), a status change with a note, "Mark do not call",
 * and the Interested leads list's columns and sort. Server functions run
 * against a seeded in-memory database with `requireUser()` mocked, as in
 * leads.test.ts.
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
const NOW = new Date();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;

const q = (overrides: Partial<LeadQuery> = {}): LeadQuery => ({ ...EMPTY_QUERY, ...overrides });

/** A fresh organization with one lead, so each test changes its own. */
async function makeLead(
  values: {
    repId?: string | null;
    status?: LeadStatus;
    doNotCall?: boolean;
    nextStep?: string | null;
    dueDate?: string | null;
    agreedTime?: Date | null;
    workTab?: string | null;
    phone?: string;
  } = {},
) {
  // "test 1 lead" is not part of "test 11 lead", so a search finds one.
  const name = `Lead record test ${++n} lead`;
  const [org] = await db()
    .insert(organizations)
    .values({ name, industry: "Nonprofit", assignedRepId: values.repId ?? null })
    .returning();
  const status = values.status ?? "new";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone ?? "6095550142",
      workingEmail: "pat@example.org",
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      nextStep: values.nextStep ?? null,
      dueDate: values.dueDate ?? null,
      agreedTime: values.agreedTime ?? null,
      workTab: values.workTab ?? null,
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function historyOf(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id));
}

async function stored(leadId: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, leadId));
  return row;
}

async function capture<T>(work: () => Promise<T>): Promise<{ result: T; events: WorkspaceEvent[] }> {
  const events: WorkspaceEvent[] = [];
  const unsubscribe = subscribeToEvents((e) => events.push(e));
  try {
    return { result: await work(), events };
  } finally {
    unsubscribe();
  }
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: NOW, env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
});

describe("the working-field rules (src/lib/lead-work.ts)", () => {
  it("reads text, a date and an Eastern date-time; empty clears", () => {
    const parsed = parseLeadWorkEdit({
      nextStep: "  Send the   case studies ",
      dueDate: "2026-12-22",
      agreedTime: "2026-12-22T14:30",
      workTab: "Warm leads",
    });
    expect(parsed).toEqual({
      ok: true,
      changes: {
        nextStep: "Send the case studies",
        dueDate: "2026-12-22",
        // 2:30 PM Eastern in winter is 19:30 UTC.
        agreedTime: new Date("2026-12-22T19:30:00.000Z"),
        workTab: "Warm leads",
      },
    });
    expect(parseLeadWorkEdit({ nextStep: " ", dueDate: "", agreedTime: "", workTab: "" })).toEqual({
      ok: true,
      changes: { nextStep: null, dueDate: null, agreedTime: null, workTab: null },
    });
  });

  it("handles daylight saving: a July time is four hours behind UTC", () => {
    const parsed = parseLeadWorkEdit({ agreedTime: "2026-07-01T09:00" });
    expect(parsed.ok && parsed.changes.agreedTime?.toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(easternInputValue("2026-07-01T13:00:00.000Z")).toBe("2026-07-01T09:00");
    expect(easternInputValue("2026-12-22T19:30:00.000Z")).toBe("2026-12-22T14:30");
    expect(easternInputValue(null)).toBe("");
  });

  it("refuses bad values with a message naming the field", () => {
    expect(parseLeadWorkEdit({ dueDate: "2026-02-30" })).toMatchObject({ ok: false, field: "dueDate" });
    expect(parseLeadWorkEdit({ dueDate: "next tuesday" })).toMatchObject({ ok: false, field: "dueDate" });
    expect(parseLeadWorkEdit({ dueDate: "12/22/2026" })).toMatchObject({ ok: false, field: "dueDate" });
    expect(parseLeadWorkEdit({ agreedTime: "2026-12-22" })).toMatchObject({ ok: false, field: "agreedTime" });
    expect(parseLeadWorkEdit({ agreedTime: "2026-12-22T25:00" })).toMatchObject({ ok: false, field: "agreedTime" });
    expect(parseLeadWorkEdit({ nextStep: "x".repeat(501) })).toMatchObject({ ok: false, field: "nextStep" });
    expect(parseLeadWorkEdit({ workTab: "x".repeat(81) })).toMatchObject({ ok: false, field: "workTab" });
    expect(parseLeadWorkEdit({ status: "interested" })).toMatchObject({ ok: false, field: null });
    expect(parseLeadWorkEdit({ doNotCall: "false" })).toMatchObject({ ok: false, field: null });
    expect(parseLeadWorkEdit({ nextStep: 5 })).toMatchObject({ ok: false, field: "nextStep" });
    expect(parseLeadWorkEdit(null)).toMatchObject({ ok: false });
    expect(parseLeadWorkEdit([])).toMatchObject({ ok: false });
  });

  it("the form starts from the lead and sends only what changed", () => {
    const initial = leadWorkFormValues({
      nextStep: "First call",
      dueDate: "2026-12-19",
      agreedTime: "2026-12-19T15:00:00.000Z",
      workTab: null,
    });
    expect(initial).toEqual({ nextStep: "First call", dueDate: "2026-12-19", agreedTime: "2026-12-19T10:00", workTab: "" });
    expect(changedWorkFields(initial, { ...initial, nextStep: "First call " })).toEqual({});
    expect(changedWorkFields(initial, { ...initial, dueDate: "", workTab: "Warm" })).toEqual({ dueDate: "", workTab: "Warm" });
  });

  it("describes an edit for the timeline", () => {
    expect(
      describeLeadWorkEdit({ nextStep: "Send the deck", dueDate: "2026-12-22", agreedTime: null }),
    ).toBe("Edited next step, due date and agreed time. Next step: Send the deck. Due date: Dec 22, 2026. Agreed time: none.");
    expect(describeLeadWorkEdit({ agreedTime: new Date("2026-12-22T19:30:00.000Z") })).toBe(
      "Edited agreed time. Agreed time: Dec 22, 2026, 2:30 PM ET.",
    );
    expect(formatLongDate("2027-01-05")).toBe("Jan 5, 2027");
  });

  it("admins, and reps on their own and unassigned leads, may edit the working fields and the organization", () => {
    for (const can of [canEditLeadWork, canEditOrganization]) {
      expect(can({ id: "a", role: "admin" }, null)).toBe(true);
      expect(can({ id: "a", role: "admin" }, "someone")).toBe(true);
      expect(can({ id: "r", role: "rep" }, "r")).toBe(true);
      expect(can({ id: "r", role: "rep" }, null)).toBe(true);
      expect(can({ id: "r", role: "rep" }, "other")).toBe(false);
    }
  });

  it("anyone may claim an unassigned lead; a lead with a rep needs assigning", () => {
    expect(canClaimLead({ id: "r", role: "rep" }, null)).toBe(true);
    expect(canClaimLead({ id: "a", role: "admin" }, null)).toBe(true);
    expect(canClaimLead({ id: "r", role: "rep" }, "r")).toBe(false);
    expect(canClaimLead({ id: "r", role: "rep" }, "other")).toBe(false);
    expect(canClaimLead({ id: "a", role: "admin" }, "other")).toBe(false);
    // Claiming doesn't grant assigning.
    expect(canAssignReps({ id: "r", role: "rep" })).toBe(false);
  });
});

describe("updateLeadWork", () => {
  it("needs a signed-in user", async () => {
    const { lead } = await makeLead();
    session.user = null;
    await expect(updateLeadWork(lead.id, { nextStep: "x" })).rejects.toThrow("NEXT_REDIRECT");
    await expect(markLeadDoNotCall(lead.id)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("saves the changed fields, bumps the version, writes one edit entry and publishes the change", async () => {
    const { lead } = await makeLead({ repId: sehar.id, nextStep: "First call", workTab: "Cold calls" });
    session.user = sehar;
    const { result, events } = await capture(() =>
      updateLeadWork(lead.id, {
        nextStep: "Send the case studies",
        dueDate: "2026-12-22",
        agreedTime: "2026-12-22T14:30",
        workTab: "Cold calls",
      }),
    );

    // Work tab was sent but didn't differ, so it isn't counted as changed.
    expect(result.changed).toEqual(["nextStep", "dueDate", "agreedTime"]);
    expect(result.lead).toMatchObject({
      nextStep: "Send the case studies",
      dueDate: "2026-12-22",
      agreedTime: "2026-12-22T19:30:00.000Z",
      workTab: "Cold calls",
      version: lead.version + 1,
      status: "new",
    });
    const row = await stored(lead.id);
    expect(row.agreedTime?.toISOString()).toBe("2026-12-22T19:30:00.000Z");
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "edit",
      fromStatus: "new",
      toStatus: "new",
      changedById: sehar.id,
      source: "manual",
      note: "Edited next step, due date and agreed time. Next step: Send the case studies. Due date: Dec 22, 2026. Agreed time: Dec 22, 2026, 2:30 PM ET.",
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "lead.changed",
      lead: { id: lead.id, nextStep: "Send the case studies", dueDate: "2026-12-22" },
      change: { kind: "edit", actorName: "Sehar" },
    });
    // The rep's own and admins' screens hear it; another rep's don't.
    expect(eventForViewer(events[0], { id: sehar.id, role: "rep" })?.type).toBe("lead.changed");
    expect(eventForViewer(events[0], { id: admin.id, role: "admin" })?.type).toBe("lead.changed");
    expect(eventForViewer(events[0], { id: eman.id, role: "rep" })).toBeNull();
  });

  it("clears fields sent empty", async () => {
    const { lead } = await makeLead({
      nextStep: "First call",
      dueDate: "2026-12-19",
      agreedTime: easternInstant("2026-12-19", 10, 0),
      workTab: "Cold calls",
    });
    const { result } = await updateLeadWork(lead.id, { nextStep: "", dueDate: "", agreedTime: "", workTab: "" }).then((r) => ({
      result: r,
    }));
    expect(result.lead).toMatchObject({ nextStep: null, dueDate: null, agreedTime: null, workTab: null });
    const [entry] = await historyOf(lead.id);
    expect(entry.note).toBe(
      "Edited next step, due date, agreed time and work tab. Next step: none. Due date: none. Agreed time: none. Work tab: none.",
    );
  });

  it("writes and publishes nothing when nothing differs", async () => {
    const { lead } = await makeLead({ nextStep: "First call", agreedTime: easternInstant("2026-12-19", 10, 0) });
    const before = await historyOf(lead.id);
    const { result, events } = await capture(() =>
      updateLeadWork(lead.id, { nextStep: "First call", agreedTime: "2026-12-19T10:00" }),
    );
    expect(result.changed).toEqual([]);
    expect(result.lead.version).toBe(lead.version);
    expect(await historyOf(lead.id)).toHaveLength(before.length);
    expect(events).toHaveLength(0);
  });

  it("lets a rep edit an unassigned lead (it stays unassigned), and refuses another rep's lead, changing nothing", async () => {
    const open = await makeLead({ nextStep: "Shared plan" });
    const theirs = await makeLead({ repId: eman.id, nextStep: "Eman's plan" });
    session.user = sehar;
    const { lead: saved } = await updateLeadWork(open.lead.id, { nextStep: "Call after the board meeting" });
    expect(saved).toMatchObject({ nextStep: "Call after the board meeting", assignedRepId: null });
    const [entry] = await historyOf(open.lead.id);
    expect(entry).toMatchObject({ kind: "edit", changedById: sehar.id });

    await expect(updateLeadWork(theirs.lead.id, { nextStep: "Mine now" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await stored(theirs.lead.id)).nextStep).toBe("Eman's plan");
    expect(await historyOf(theirs.lead.id)).toHaveLength(0);
  });

  it("lets an admin edit anyone's lead", async () => {
    const { lead } = await makeLead({ repId: eman.id });
    const { lead: saved } = await updateLeadWork(lead.id, { workTab: "Admin review" });
    expect(saved.workTab).toBe("Admin review");
  });

  it("refuses bad input, a bad id, a missing lead and a deleted one", async () => {
    const { lead } = await makeLead();
    await expect(updateLeadWork(lead.id, { dueDate: "tomorrow" })).rejects.toBeInstanceOf(InvalidInputError);
    // @ts-expect-error: not a working field
    await expect(updateLeadWork(lead.id, { status: "interested" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(updateLeadWork("nope", { nextStep: "x" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(updateLeadWork("00000000-0000-4000-8000-000000000000", { nextStep: "x" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const gone = await makeLead();
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, gone.lead.id));
    await expect(updateLeadWork(gone.lead.id, { nextStep: "x" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("is allowed on a do-not-call lead and keeps the flag", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    const { lead: saved } = await updateLeadWork(lead.id, { nextStep: "Leave them be" });
    expect(saved).toMatchObject({ nextStep: "Leave them be", doNotCall: true, status: "do_not_call" });
  });

  it("the record says who may edit and claim: admins, and reps on their own and unassigned leads", async () => {
    const mine = await makeLead({ repId: sehar.id });
    const open = await makeLead();
    expect((await getLead(open.lead.id)).canEditWork).toBe(true);
    session.user = sehar;
    expect(await getLead(mine.lead.id)).toMatchObject({ canEditWork: true, canClaim: false });
    const openDetail = await getLead(open.lead.id);
    expect(openDetail).toMatchObject({ canEdit: true, canEditWork: true, canClaim: true, canAssign: false });
    const record = await getOrganizationRecord(mine.org.id);
    expect(record.state === "ready" && record.lead?.canEditWork).toBe(true);
  });
});

describe("a status change with a note", () => {
  it("saves the note on the status change's own timeline row", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await changeLeadStatus(lead.id, "interested", "Wants a proposal by Friday");
    const history = await historyOf(lead.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      kind: "status_change",
      fromStatus: "new",
      toStatus: "interested",
      note: "Wants a proposal by Friday",
    });
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ kind: "status_change", toStatus: "interested", note: "Wants a proposal by Friday" });
  });

  it("without a note writes the status row with no note (and, unit 3.7e, still logs the outcome)", async () => {
    const { lead } = await makeLead();
    await changeLeadStatus(lead.id, "voicemail");
    const history = await historyOf(lead.id);
    expect(history.find((h) => h.source === "manual")).toMatchObject({ kind: "status_change", toStatus: "voicemail", note: null });
    // Done rule follow-up.md 1a: the follow-up starts as it would with a note.
    expect(history[0]).toMatchObject({ kind: "track_started", source: "crm" });
  });

  // Unit 3.7a: a call outcome logged again (No answer, Voicemail, ...) is a logged attempt that
  // drives the follow-up track, so it is a status row from and to the same status.
  it("a repeatable outcome it already has, with a note, is logged again and starts its track", async () => {
    const { lead } = await makeLead({ status: "voicemail" });
    const after = await changeLeadStatus(lead.id, "voicemail", "Left a second message");
    expect(after.status).toBe("voicemail");
    const history = await historyOf(lead.id);
    const own = history.filter((r) => !r.kind.startsWith("track_"));
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ kind: "status_change", fromStatus: "voicemail", toStatus: "voicemail", note: "Left a second message" });
    expect(history.filter((r) => r.kind === "track_started")).toHaveLength(1);
  });

  it("a status that isn't a call outcome, set again with a note, is kept as a plain note", async () => {
    const { lead } = await makeLead({ status: "interested" });
    const after = await changeLeadStatus(lead.id, "interested", "Sent the deck");
    expect(after.status).toBe("interested");
    const history = await historyOf(lead.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: "note", fromStatus: "interested", toStatus: "interested", note: "Sent the deck" });
  });

  it("refuses a note that is too long", async () => {
    const { lead } = await makeLead();
    await expect(changeLeadStatus(lead.id, "interested", "x".repeat(2001))).rejects.toBeInstanceOf(InvalidInputError);
    expect((await stored(lead.id)).status).toBe("new");
  });
});

describe("markLeadDoNotCall", () => {
  it("sets the status and the flag in one change with the reason on the timeline, and publishes it", async () => {
    // A number of its own: the other test leads share 6095550142, and marking
    // this one would pause them too (unit 2.4b), each with its own event.
    const { lead } = await makeLead({ repId: sehar.id, status: "interested", phone: "6095559911" });
    session.user = sehar;
    const { result, events } = await capture(() => markLeadDoNotCall(lead.id, "Asked us never to call again"));
    expect(result).toMatchObject({ status: "do_not_call", doNotCall: true, version: lead.version + 1 });
    const [entry] = await historyOf(lead.id);
    expect(entry).toMatchObject({
      kind: "status_change",
      fromStatus: "interested",
      toStatus: "do_not_call",
      note: "Asked us never to call again",
      changedById: sehar.id,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "lead.changed", lead: { id: lead.id, doNotCall: true } });
  });

  it("Undo (a status change back) keeps the flag", async () => {
    const { lead } = await makeLead({ status: "voicemail" });
    await markLeadDoNotCall(lead.id);
    const undone = await changeLeadStatus(lead.id, "voicemail");
    expect(undone).toMatchObject({ status: "voicemail", doNotCall: true });
    expect((await stored(lead.id)).doNotCall).toBe(true);
    // A flagged lead is never in a download.
    const csv = await exportLeadsCsv(q({ q: (await getLead(lead.id)).organizationName }));
    expect(csv.rowCount).toBe(0);
    expect(csv.leftOutDoNotCall).toBe(1);
  });

  it("marks a flagged lead that moved to another status back to Do not call", async () => {
    const { lead } = await makeLead({ status: "interested", doNotCall: true });
    const marked = await markLeadDoNotCall(lead.id);
    expect(marked).toMatchObject({ status: "do_not_call", doNotCall: true });
  });

  it("leaves a lead that is already Do not call as it is", async () => {
    const { lead } = await makeLead({ status: "do_not_call" });
    const { result, events } = await capture(() => markLeadDoNotCall(lead.id, "again"));
    expect(result.version).toBe(lead.version);
    expect(await historyOf(lead.id)).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("a rep may mark their own and unassigned leads, not another rep's; an admin may mark any", async () => {
    const open = await makeLead();
    const theirs = await makeLead({ repId: eman.id });
    session.user = sehar;
    expect(await markLeadDoNotCall(open.lead.id)).toMatchObject({ status: "do_not_call", doNotCall: true, assignedRepId: null });
    await expect(markLeadDoNotCall(theirs.lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await stored(theirs.lead.id)).toMatchObject({ status: "new", doNotCall: false });
    session.user = admin;
    expect(await markLeadDoNotCall(theirs.lead.id)).toMatchObject({ status: "do_not_call", doNotCall: true });
  });
});

describe("claimLead (Assign to me)", () => {
  it("gives an unassigned lead and its organization to the rep, with an assignment on the timeline", async () => {
    const { lead, org } = await makeLead({ status: "voicemail" });
    session.user = sehar;
    const { result, events } = await capture(() => claimLead(lead.id));
    expect(result).toMatchObject({ id: lead.id, assignedRepId: sehar.id, assignedRepName: "Sehar", status: "voicemail", version: lead.version + 1 });
    const [savedOrg] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(savedOrg.assignedRepId).toBe(sehar.id);
    const [entry] = await historyOf(lead.id);
    // The same row as an admin's assignment.
    expect(entry).toMatchObject({
      kind: "assignment",
      fromStatus: "voicemail",
      toStatus: "voicemail",
      note: "Assigned to Sehar",
      source: "manual",
      changedById: sehar.id,
    });

    // Live: the rep and admins get the change; every other rep is told to hide it.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "lead.changed", previousAssignedRepId: null, change: { kind: "assignment" } });
    expect(eventForViewer(events[0], { id: sehar.id, role: "rep" })?.type).toBe("lead.changed");
    expect(eventForViewer(events[0], { id: admin.id, role: "admin" })?.type).toBe("lead.changed");
    expect(eventForViewer(events[0], { id: eman.id, role: "rep" })).toMatchObject({ type: "lead.hidden", leadId: lead.id });

    // Now Sehar's own: Eman can no longer see it.
    session.user = eman;
    await expect(getLead(lead.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("needs no Can assign reps permission, and works for admins too", async () => {
    expect(sehar.canAssignReps).toBe(false);
    const forRep = await makeLead();
    session.user = sehar;
    expect((await claimLead(forRep.lead.id)).assignedRepId).toBe(sehar.id);
    const forAdmin = await makeLead();
    session.user = admin;
    expect((await claimLead(forAdmin.lead.id)).assignedRepId).toBe(admin.id);
  });

  it("leaves a lead that is already theirs as it is", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    const { result, events } = await capture(() => claimLead(lead.id));
    expect(result.version).toBe(lead.version);
    expect(events).toHaveLength(0);
    expect(await historyOf(lead.id)).toHaveLength(0);
  });

  it("refuses to take a lead that has a rep, for reps and admins alike (that is reassigning)", async () => {
    const theirs = await makeLead({ repId: eman.id });
    session.user = sehar;
    // A rep can't even see it.
    await expect(claimLead(theirs.lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    session.user = admin;
    await expect(claimLead(theirs.lead.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await stored(theirs.lead.id)).assignedRepId).toBe(eman.id);
    expect(await historyOf(theirs.lead.id)).toHaveLength(0);
  });

  it("a rep still can't reassign or give leads to someone else without the permission", async () => {
    const open = await makeLead();
    session.user = sehar;
    await expect(assignRep([open.lead.id], eman.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(assignRep([open.lead.id], sehar.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await stored(open.lead.id)).assignedRepId).toBeNull();
  });

  it("refuses a missing, deleted or bad id, and nobody signed in", async () => {
    const gone = await makeLead();
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, gone.lead.id));
    session.user = sehar;
    await expect(claimLead(gone.lead.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(claimLead("nope")).rejects.toBeInstanceOf(NotFoundError);
    session.user = null;
    await expect(claimLead(gone.lead.id)).rejects.toThrow("NEXT_REDIRECT");
  });
});

describe("the Interested leads list", () => {
  it("lists the interested statuses with their working fields, for the viewer's own and unassigned leads", async () => {
    const tag = "Interestedcheck";
    const mine = await makeLead({ repId: sehar.id, status: "interested", nextStep: "Proposal", dueDate: "2026-12-22" });
    await db().update(organizations).set({ name: `${tag} mine` }).where(eq(organizations.id, mine.org.id));
    const open = await makeLead({ status: "meeting_booked", agreedTime: easternInstant("2026-12-23", 11, 0) });
    await db().update(organizations).set({ name: `${tag} open` }).where(eq(organizations.id, open.org.id));
    const theirs = await makeLead({ repId: eman.id, status: "interested" });
    await db().update(organizations).set({ name: `${tag} theirs` }).where(eq(organizations.id, theirs.org.id));
    const cold = await makeLead({ status: "voicemail" });
    await db().update(organizations).set({ name: `${tag} cold` }).where(eq(organizations.id, cold.org.id));
    // The other two warm outcomes (user decision 2026-12-19, unit 1.7).
    const moreInfo = await makeLead({ repId: sehar.id, status: "requested_more_info" });
    await db().update(organizations).set({ name: `${tag} moreinfo` }).where(eq(organizations.id, moreInfo.org.id));
    const emailAsked = await makeLead({ status: "email_requested" });
    await db().update(organizations).set({ name: `${tag} emailasked` }).where(eq(organizations.id, emailAsked.org.id));
    const notInterested = await makeLead({ status: "not_interested" });
    await db().update(organizations).set({ name: `${tag} nope` }).where(eq(organizations.id, notInterested.org.id));

    // Unit 3.7a adds Callback requested and Missed meeting (both still in play); Nurture is not on it.
    expect([...INTERESTED_STATUSES]).toEqual([
      "interested",
      "requested_more_info",
      "email_requested",
      "callback_requested",
      "meeting_booked",
      "missed_meeting",
    ]);

    session.user = sehar;
    const page = await listLeads(q({ q: tag, statuses: [...INTERESTED_STATUSES] }));
    expect(page.rows.map((r) => r.id).sort()).toEqual(
      [mine.lead.id, open.lead.id, moreInfo.lead.id, emailAsked.lead.id].sort(),
    );
    expect(page.rows.find((r) => r.id === mine.lead.id)).toMatchObject({ nextStep: "Proposal", dueDate: "2026-12-22" });
    expect(page.rows.find((r) => r.id === open.lead.id)?.agreedTime).toBe(easternInstant("2026-12-23", 11, 0).toISOString());

    session.user = admin;
    const all = await listLeads(q({ q: tag, statuses: [...INTERESTED_STATUSES] }));
    expect(all.rows).toHaveLength(5);
    expect(all.rows.map((r) => r.id)).not.toContain(cold.lead.id);
    expect(all.rows.map((r) => r.id)).not.toContain(notInterested.lead.id);
  });

  it("sorts by agreed time, empty ones last", async () => {
    const tag = "Agreedsort";
    const later = await makeLead({ status: "interested", agreedTime: easternInstant("2026-12-24", 9, 0) });
    const sooner = await makeLead({ status: "interested", agreedTime: easternInstant("2026-12-23", 9, 0) });
    const none = await makeLead({ status: "interested" });
    for (const [lead, suffix] of [
      [later, "c"],
      [sooner, "b"],
      [none, "a"],
    ] as const) {
      await db().update(organizations).set({ name: `${tag} ${suffix}` }).where(eq(organizations.id, lead.org.id));
    }
    expect(parseLeadQuery({ sort: "agreed" }).sort).toBe("agreed");
    const asc = await listLeads(q({ q: tag, sort: "agreed", dir: "asc" }));
    expect(asc.rows.map((r) => r.id)).toEqual([sooner.lead.id, later.lead.id, none.lead.id]);
    const descending = await listLeads(q({ q: tag, sort: "agreed", dir: "desc" }));
    expect(descending.rows.map((r) => r.id)).toEqual([later.lead.id, sooner.lead.id, none.lead.id]);
  });
});
