import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { ORGANIZATION_CSV_COLUMNS, parseCsv } from "@/lib/csv";
import { EMPTY_QUERY, type LeadQuery } from "@/lib/lead-query";
import type { ClientEvent } from "@/lib/lead-types";
import { PIPELINE_ORDER } from "@/lib/statuses";
import { easternDate, easternInstant } from "@/lib/time";
import { ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import {
  addLeadNote,
  assignRep,
  bulkChangeLeadStatus,
  changeLeadStatus,
  exportLeadsCsv,
  getLead,
  getToday,
  listBoardLeads,
  listLeads,
} from "@/server/leads";
import { getOrganization, listOrganizations } from "@/server/organizations";
import { searchWorkspace } from "@/server/search";
import { listTeam } from "@/server/team";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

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
// The real clock: timeline entries written by the tests get the database's
// now(), so the seed's "earlier today" changes must really be in the past.
const NOW = new Date();
const TODAY = easternDate(NOW);

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;

const q = (overrides: Partial<LeadQuery> = {}): LeadQuery => ({ ...EMPTY_QUERY, ...overrides });

async function leadOf(repId: string | null) {
  const [row] = await db()
    .select({ id: leads.id, status: leads.status })
    .from(leads)
    .where(
      and(
        repId === null ? sql`${leads.assignedRepId} is null` : eq(leads.assignedRepId, repId),
        eq(leads.doNotCall, false),
        // The seed keeps two organizations in Trash; tests work on live leads.
        isNull(leads.deletedAt),
      ),
    )
    .limit(1);
  return row;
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

describe("sign-in is required", () => {
  it("every server function refuses when nobody is signed in", async () => {
    session.user = null;
    const id = (await leadOf(sehar.id)).id;
    await expect(listLeads(q())).rejects.toThrow("NEXT_REDIRECT");
    await expect(listBoardLeads(q())).rejects.toThrow("NEXT_REDIRECT");
    await expect(getLead(id)).rejects.toThrow("NEXT_REDIRECT");
    await expect(getToday()).rejects.toThrow("NEXT_REDIRECT");
    await expect(changeLeadStatus(id, "interested")).rejects.toThrow("NEXT_REDIRECT");
    await expect(addLeadNote(id, "hello")).rejects.toThrow("NEXT_REDIRECT");
    await expect(assignRep([id], null)).rejects.toThrow("NEXT_REDIRECT");
    await expect(exportLeadsCsv(q())).rejects.toThrow("NEXT_REDIRECT");
    await expect(listOrganizations()).rejects.toThrow("NEXT_REDIRECT");
    await expect(searchWorkspace("garden")).rejects.toThrow("NEXT_REDIRECT");
    await expect(listTeam()).rejects.toThrow("NEXT_REDIRECT");
  });
});

describe("who sees which leads", () => {
  it("an admin sees every lead", async () => {
    const page = await listLeads(q(), { now: NOW });
    expect(page.total).toBe(60);
  });

  it("a rep sees only leads assigned to them and unassigned ones", async () => {
    session.user = sehar;
    const page = await listLeads(q(), { now: NOW });
    expect(page.total).toBeGreaterThan(0);
    expect(page.total).toBeLessThan(60);
    for (const lead of page.rows) expect([sehar.id, null]).toContain(lead.assignedRepId);
    const board = await listBoardLeads(q(), { now: NOW });
    for (const lead of board.rows) expect([sehar.id, null]).toContain(lead.assignedRepId);
  });

  it("a rep can't open another rep's lead", async () => {
    session.user = sehar;
    const other = await leadOf(eman.id);
    await expect(getLead(other.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a rep's organizations list follows the same rule", async () => {
    session.user = sehar;
    const { rows } = await listOrganizations();
    for (const org of rows) expect([sehar.id, null]).toContain(org.assignedRepId);
  });

  it("an admin opens any lead with its organization and timeline", async () => {
    const id = (await leadOf(eman.id)).id;
    const detail = await getLead(id);
    expect(detail.id).toBe(id);
    expect(detail.organizationName).toBeTruthy();
    expect(detail.timeline.length).toBeGreaterThan(0);
    expect(detail.canEdit).toBe(true);
    expect(detail.canAssign).toBe(true);
    const org = await getOrganization(detail.organizationId);
    expect(org.leadIds).toContain(id);
  });

  it("does not return soft-deleted leads", async () => {
    const id = (await leadOf(null)).id;
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, id));
    try {
      await expect(getLead(id)).rejects.toBeInstanceOf(NotFoundError);
      const page = await listLeads(q(), { now: NOW });
      expect(page.rows.map((r) => r.id)).not.toContain(id);
    } finally {
      await db().update(leads).set({ deletedAt: null }).where(eq(leads.id, id));
    }
  });
});

describe("changeLeadStatus", () => {
  it("changes the status, bumps the version and writes the timeline", async () => {
    session.user = sehar;
    const lead = await leadOf(sehar.id);
    const target = lead.status === "interested" ? "voicemail" : "interested";
    const before = await getLead(lead.id);

    const updated = await changeLeadStatus(lead.id, target, "Wants a call back after the board meeting");

    expect(updated.status).toBe(target);
    expect(updated.version).toBe(before.version + 1);
    const history = await db()
      .select()
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.leadId, lead.id))
      .orderBy(sql`${leadStatusHistory.createdAt} desc`)
      .limit(1);
    expect(history[0]).toMatchObject({
      kind: "status_change",
      fromStatus: lead.status,
      toStatus: target,
      changedById: sehar.id,
      source: "manual",
      note: "Wants a call back after the board meeting",
    });
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ toStatus: target, actorName: "Sehar" });
  });

  it("refuses a rep changing another rep's lead, and changes nothing", async () => {
    session.user = sehar;
    const other = await leadOf(eman.id);
    const historyBefore = await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, other.id));

    await expect(changeLeadStatus(other.id, "interested")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(addLeadNote(other.id, "sneaky")).rejects.toBeInstanceOf(ForbiddenError);

    const [after] = await db().select().from(leads).where(eq(leads.id, other.id));
    expect(after.status).toBe(other.status);
    expect(await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, other.id))).toBe(historyBefore);
  });

  it("lets a rep change an unassigned lead", async () => {
    session.user = sehar;
    const lead = await leadOf(null);
    const target = lead.status === "no_answer" ? "voicemail" : "no_answer";
    expect((await changeLeadStatus(lead.id, target)).status).toBe(target);
  });

  it("lets an admin change anyone's lead", async () => {
    const lead = await leadOf(sehar.id);
    const target = lead.status === "email_requested" ? "voicemail" : "email_requested";
    expect((await changeLeadStatus(lead.id, target)).status).toBe(target);
  });

  it("sets do-not-call with the status and keeps it after the status changes again", async () => {
    const lead = await leadOf(sehar.id);
    const dnc = await changeLeadStatus(lead.id, "do_not_call");
    expect(dnc).toMatchObject({ status: "do_not_call", doNotCall: true });

    const moved = await changeLeadStatus(lead.id, "interested");
    expect(moved).toMatchObject({ status: "interested", doNotCall: true });
    const [row] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(row.doNotCall).toBe(true);
  });

  it("the database refuses a Do not call status without the flag", async () => {
    const lead = await leadOf(null);
    await expect(
      db().execute(sql`update leads set status = 'do_not_call', do_not_call = false where id = ${lead.id}`),
    ).rejects.toThrow();
  });

  it("choosing the current status writes nothing", async () => {
    const lead = await leadOf(eman.id);
    const count = await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, lead.id));
    const same = await changeLeadStatus(lead.id, lead.status);
    expect(same.status).toBe(lead.status);
    expect(await db().$count(leadStatusHistory, eq(leadStatusHistory.leadId, lead.id))).toBe(count);
  });

  it("refuses an unknown status, a bad id and a missing lead", async () => {
    const lead = await leadOf(eman.id);
    // @ts-expect-error: not a status
    await expect(changeLeadStatus(lead.id, "lost")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(changeLeadStatus("not-a-uuid", "interested")).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      changeLeadStatus("00000000-0000-4000-8000-000000000000", "interested"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("bulk change applies to the rep's own leads and refuses the rest", async () => {
    session.user = sehar;
    const mine = await leadOf(sehar.id);
    const theirs = await leadOf(eman.id);
    const result = await bulkChangeLeadStatus([mine.id, theirs.id], "voicemail");
    expect(result.changed.map((l) => l.id)).toEqual([mine.id]);
    expect(result.refused.map((r) => r.leadId)).toEqual([theirs.id]);
  });
});

describe("notes and reps", () => {
  it("adds a note to the timeline without changing the status", async () => {
    const lead = await leadOf(sehar.id);
    const updated = await addLeadNote(lead.id, "  Left a message with the front desk.  ");
    expect(updated.status).toBe((await db().select().from(leads).where(eq(leads.id, lead.id)))[0].status);
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ kind: "note", note: "Left a message with the front desk." });
  });

  it("refuses an empty note", async () => {
    const lead = await leadOf(sehar.id);
    await expect(addLeadNote(lead.id, "   ")).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("only admins assign reps", async () => {
    session.user = sehar;
    const lead = await leadOf(null);
    await expect(assignRep([lead.id], sehar.id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("an admin assigns a lead and its organization to a rep, with a timeline entry", async () => {
    const lead = await leadOf(null);
    const [assigned] = await assignRep([lead.id], sehar.id);
    expect(assigned).toMatchObject({ assignedRepId: sehar.id, assignedRepName: "Sehar" });
    const [org] = await db().select().from(organizations).where(eq(organizations.id, assigned.organizationId));
    expect(org.assignedRepId).toBe(sehar.id);
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ kind: "assignment", note: "Assigned to Sehar" });
    await assignRep([lead.id], null);
  });

  it("refuses assigning to a disabled user", async () => {
    const [disabled] = await db()
      .insert(users)
      .values({ email: "gone@properlypr.com", name: "Gone", status: "disabled" })
      .returning();
    const lead = await leadOf(null);
    await expect(assignRep([lead.id], disabled.id)).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("refuses assigning to someone still waiting for approval", async () => {
    const [pending] = await db()
      .insert(users)
      .values({ email: "new.rep@properlypr.com", name: "New Rep", status: "pending" })
      .returning();
    const lead = await leadOf(null);
    await expect(assignRep([lead.id], pending.id)).rejects.toThrow("Only approved team members");
    const [after] = await db().select().from(leads).where(eq(leads.id, lead.id));
    expect(after.assignedRepId).toBeNull();
  });

  it("skips leads deleted meanwhile and assigns the rest", async () => {
    const [first, second] = (await db().select().from(leads).where(and(isNull(leads.assignedRepId), isNull(leads.deletedAt))).limit(2)).map(
      (l) => l.id,
    );
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, first));
    try {
      const assigned = await assignRep([first, second], sehar.id);
      expect(assigned.map((l) => l.id)).toEqual([second]);
      const [deleted] = await db().select().from(leads).where(eq(leads.id, first));
      expect(deleted.assignedRepId).toBeNull();
    } finally {
      await db().update(leads).set({ deletedAt: null }).where(eq(leads.id, first));
      await assignRep([second], null);
    }
  });
});

describe("live update events", () => {
  it("a status change publishes the new lead and the change", async () => {
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    try {
      const lead = await leadOf(sehar.id);
      // A status with no follow-up (unit 3.7e: an outcome status would also start a track and publish its step).
      const target = lead.status === "requested_more_info" ? "not_connected" : "requested_more_info";
      await changeLeadStatus(lead.id, target);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "lead.changed",
        lead: { id: lead.id, status: target },
        change: { leadId: lead.id, fromStatus: lead.status, toStatus: target, actorName: "Waleed" },
      });
    } finally {
      unsubscribe();
    }
  });

  it("a refused change publishes nothing", async () => {
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    session.user = sehar;
    try {
      await expect(changeLeadStatus((await leadOf(eman.id)).id, "interested")).rejects.toThrow();
      expect(events).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it("each person receives only events for leads they can see", async () => {
    const events: WorkspaceEvent[] = [];
    const unsubscribe = subscribeToEvents((e) => events.push(e));
    try {
      const lead = await leadOf(eman.id);
      // A status with no follow-up, so the change is the only event (unit 3.7e).
      await changeLeadStatus(lead.id, lead.status === "requested_more_info" ? "not_connected" : "requested_more_info");
      const event = events[0];
      expect(eventForViewer(event, { id: admin.id, role: "admin" })?.type).toBe("lead.changed");
      expect(eventForViewer(event, { id: eman.id, role: "rep" })?.type).toBe("lead.changed");
      expect(eventForViewer(event, { id: sehar.id, role: "rep" })).toBeNull();

      // Reassigned away from Eman: she is told to hide it, Sehar now sees it.
      await assignRep([lead.id], sehar.id);
      const moved = events[1];
      expect(eventForViewer(moved, { id: eman.id, role: "rep" })).toEqual<ClientEvent>({
        type: "lead.hidden",
        id: moved.id,
        leadId: lead.id,
      });
      expect(eventForViewer(moved, { id: sehar.id, role: "rep" })?.type).toBe("lead.changed");
      await assignRep([lead.id], eman.id);
    } finally {
      unsubscribe();
    }
  });
});

describe("filters, search and sort", () => {
  it("filters by status", async () => {
    const page = await listLeads(q({ statuses: ["interested", "meeting_booked"] }), { now: NOW });
    expect(page.total).toBeGreaterThan(0);
    for (const row of page.rows) expect(["interested", "meeting_booked"]).toContain(row.status);
  });

  it("filters by work tab and by rep, including unassigned", async () => {
    const tab = await listLeads(q({ workTabs: ["Review"] }), { now: NOW });
    expect(tab.total).toBeGreaterThan(0);
    for (const row of tab.rows) expect(row.workTab).toBe("Review");

    const unassigned = await listLeads(q({ reps: ["unassigned"] }), { now: NOW });
    expect(unassigned.total).toBeGreaterThan(0);
    for (const row of unassigned.rows) expect(row.assignedRepId).toBeNull();

    const both = await listLeads(q({ reps: [sehar.id, "unassigned"] }), { now: NOW });
    expect(both.total).toBe(
      unassigned.total + (await listLeads(q({ reps: [sehar.id] }), { now: NOW })).total,
    );
  });

  it("filters by due date in Eastern time", async () => {
    const overdue = await listLeads(q({ due: "overdue" }), { now: NOW });
    expect(overdue.total).toBeGreaterThan(0);
    for (const row of overdue.rows) {
      expect(row.dueDate! < TODAY).toBe(true);
      expect(["not_interested", "do_not_call"]).not.toContain(row.status);
    }
    const today = await listLeads(q({ due: "today" }), { now: NOW });
    expect(today.total).toBeGreaterThan(0);
    for (const row of today.rows) expect(row.dueDate).toBe(TODAY);
    const none = await listLeads(q({ due: "none" }), { now: NOW });
    for (const row of none.rows) expect(row.dueDate).toBeNull();
  });

  it("searches organization, person and phone digits", async () => {
    const byName = await listLeads(q({ q: "turning lives" }), { now: NOW });
    expect(byName.rows.map((r) => r.organizationName)).toEqual(["180 TURNING LIVES AROUND INC"]);
    const byPhone = await listLeads(q({ q: "(609) 520-0900" }), { now: NOW });
    expect(byPhone.rows.map((r) => r.organizationName)).toEqual(["101 INC"]);
    const byPerson = await listLeads(q({ q: "rifat" }), { now: NOW });
    expect(byPerson.rows.map((r) => r.organizationName)).toEqual(["16 CRESCENT AVENUE INC"]);
    const wildcard = await listLeads(q({ q: "%" }), { now: NOW });
    expect(wildcard.total).toBe(0);
  });

  it("the palette finds an organization whose name has digits, not every lead with those digits in its phone (unit 1.8)", async () => {
    // "E2E" + "00900" used to become the phone search "200900", which is in
    // 101 INC's (609) 520-0900; 101 INC sorts first, so Enter opened it.
    const name = "E2E Palette 00900 phone";
    const [org] = await db().insert(organizations).values({ name }).returning();
    await db().insert(leads).values({ organizationId: org.id, phone: "6095550100" });
    try {
      const found = await searchWorkspace(name);
      expect(found.leads.map((l) => l.organizationName)).toEqual([name]);
      expect((await listLeads(q({ q: name }), { now: NOW })).rows.map((r) => r.organizationName)).toEqual([name]);
      // Written like a phone number, digits still search phones.
      expect((await searchWorkspace("520-0900")).leads.map((l) => l.organizationName)).toEqual(["101 INC"]);
    } finally {
      // Other tests count the seed's 60 leads.
      await db().delete(leads).where(eq(leads.organizationId, org.id));
      await db().delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it("sorts by organization in either direction and pages", async () => {
    const asc = await listLeads(q({ sort: "organization" }), { now: NOW });
    expect(asc.rows).toHaveLength(50);
    const second = await listLeads(q({ sort: "organization", page: 2 }), { now: NOW });
    expect(second.rows).toHaveLength(10);
    const ascAll = [...asc.rows, ...second.rows].map((r) => r.organizationName);
    expect(new Set(ascAll).size).toBe(60);
    const desc = [
      ...(await listLeads(q({ sort: "organization", dir: "desc" }), { now: NOW })).rows,
      ...(await listLeads(q({ sort: "organization", dir: "desc", page: 2 }), { now: NOW })).rows,
    ].map((r) => r.organizationName);
    expect(desc).toEqual([...ascAll].reverse());
    // The sample's digit-led names come first.
    expect(ascAll[0]).toBe("101 INC");
  });

  it("sorts by status in pipeline order", async () => {
    const page = await listLeads(q({ sort: "status" }), { now: NOW });
    const ranks = page.rows.map((r) => PIPELINE_ORDER.indexOf(r.status));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  });

  it("the palette search finds organizations and teammates", async () => {
    const results = await searchWorkspace("crescent");
    expect(results.leads.map((l) => l.organizationName)).toContain("16 CRESCENT AVENUE INC");
    const people = await searchWorkspace("sehar");
    expect(people.people.map((p) => p.email)).toContain("sehar@properlypr.com");
  });
});

describe("Today", () => {
  it("lists agreed times today in order, calls due today and overdue follow-ups", async () => {
    const data = await getToday({ now: NOW });
    expect(data.today).toBe(TODAY);
    expect(data.agreed.length).toBeGreaterThan(0);
    const start = easternInstant(TODAY).getTime();
    const times = data.agreed.map((l) => new Date(l.agreedTime!).getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    for (const t of times) {
      expect(t).toBeGreaterThanOrEqual(start);
      expect(easternDate(new Date(t))).toBe(TODAY);
    }
    for (const l of data.dueToday) expect(l.dueDate).toBe(TODAY);
    for (const l of data.overdue) expect(l.dueDate! < TODAY).toBe(true);
    for (const l of [...data.agreed, ...data.dueToday, ...data.overdue]) {
      expect(l.doNotCall).toBe(false);
    }
  });

  it("includes changes made today, newest first", async () => {
    const data = await getToday({ now: new Date() });
    expect(data.changes.length).toBeGreaterThan(0);
    const times = data.changes.map((c) => c.at);
    expect(times).toEqual([...times].sort().reverse());
  });
});

describe("Download CSV", () => {
  const sampleHeader = parseCsv(
    readFileSync(path.join(process.cwd(), "docs", "samples", "organizations.csv"), "utf8"),
  )[0];

  it("uses the 24 columns of the sample file, in order", async () => {
    expect(ORGANIZATION_CSV_COLUMNS).toEqual(sampleHeader);
    const { csv } = await exportLeadsCsv(q(), { now: NOW });
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(sampleHeader);
    expect(rows[0]).toHaveLength(24);
    for (const row of rows.slice(1)) expect(row).toHaveLength(24);
  });

  it("writes a sample organization back in the same format", async () => {
    const { csv } = await exportLeadsCsv(q({ q: "120 EAST STATE" }), { now: NOW });
    const [, row] = parseCsv(csv);
    const record = Object.fromEntries(sampleHeader.map((h, i) => [h, row[i]]));
    expect(record).toMatchObject({
      Organization: "120 EAST STATE INCORPORATED",
      EIN: "881410939",
      Phone: "6092406273",
      "Email allowed?": "Unknown",
      "Assigned rep": "Sehar",
      "Focus area": "A82",
      "Reported revenue (USD)": "571203",
      "Tax period": "2025-06",
      "Work tab": "Cold Call Sequence",
      "Next step": "Cold call 2",
      "Due date": "2026-12-04",
      "Agreed time (ET)": "",
    });
  });

  it("exports only the current filter", async () => {
    const page = await listLeads(q({ workTabs: ["Review"] }), { now: NOW });
    const { rowCount, leftOutDoNotCall } = await exportLeadsCsv(q({ workTabs: ["Review"] }), { now: NOW });
    expect(rowCount + leftOutDoNotCall).toBe(page.total);
  });

  it("never includes a do-not-call lead (done rules 2 and 5)", async () => {
    const dnc = await db().select({ id: leads.id }).from(leads).where(eq(leads.doNotCall, true));
    expect(dnc.length).toBeGreaterThan(0);
    const { csv, leftOutDoNotCall } = await exportLeadsCsv(q(), { now: NOW });
    expect(leftOutDoNotCall).toBe(dnc.length);
    const statuses = parseCsv(csv).slice(1).map((r) => r[20]);
    expect(statuses).not.toContain("Do not call");
    const all = await listLeads(q(), { now: NOW });
    expect(parseCsv(csv).length - 1).toBe(all.total - dnc.length);
  });

  it("a rep's download holds only their leads and unassigned ones", async () => {
    session.user = sehar;
    const { csv } = await exportLeadsCsv(q(), { now: NOW });
    const reps = new Set(parseCsv(csv).slice(1).map((r) => r[12]));
    for (const rep of reps) expect(["Sehar", ""]).toContain(rep);
  });
});
