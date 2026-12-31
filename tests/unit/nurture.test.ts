import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getSection, isBuilt } from "@/components/shell/sections";
import { calls, leadEmailMessages, leadEmails, leadStatusHistory, leadTracks, leads, organizations, receivedEmails, tasks, users } from "@/db/schema";
import { trackStep, type TrackVariant } from "@/lib/follow-up";
import {
  checkInsText,
  daysAgoText,
  formatPktDay,
  newestContact,
  nurtureHref,
  parseNurtureQuery,
  NURTURE_PAGE_SIZE,
  NURTURE_UNASSIGNED,
  type NurtureList,
} from "@/lib/nurture";
import type { LeadStatus } from "@/lib/status-values";
import { addDays, easternDate } from "@/lib/time";
import { changeLeadStatus } from "@/server/leads";
import { listNurture, loadNurture } from "@/server/nurture";
import { completeTask } from "@/server/tasks";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * The Nurture page (unit 3.7d; docs/done/nurture.md 1–4 and all-features.md
 * 4): the pure rules in src/lib/nurture.ts, then the real server function
 * (src/server/nurture.ts) against an in-memory database, with nurture tracks
 * made by the real engine (a status change with a note, completing a
 * check-in) as well as written directly.
 *
 * - rule 1: only leads whose status is Nurture; organization, person, owner,
 *   last contact, next check-in and its date, check-ins done; reps their own
 *   (and unassigned) leads, admins everyone's with an owner filter.
 * - rule 2: soonest check-in first, leads with none running last.
 * - rule 3 and 4: listing changes nothing (no lead, task or track is written).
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
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let n = 0;
let callIds = 0;

const DAY = 86_400_000;

function unique(label = "nu"): string {
  n++;
  return `${label}${n}x${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function makeLead(values: { repId?: string | null; status?: LeadStatus; deleted?: boolean; orgDeleted?: boolean; name?: string } = {}) {
  const name = values.name ?? `Nurture Org ${unique()}`;
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null, mailingAddress: "1 Main St, Trenton, NJ 08608", deletedAt: values.orgDeleted ? new Date() : null })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Maria López",
      phone: "6095550100",
      workingEmail: `${unique("maria")}@example.org`,
      emailAllowed: "yes",
      status: values.status ?? "nurture",
      assignedRepId: values.repId ?? null,
      deletedAt: values.deleted ? new Date() : null,
    })
    .returning();
  return { org, lead, name };
}

/** A running nurture track whose open check-in is `step`, due `dueAt`, with `done` check-ins before it, as the engine leaves it. */
async function nurtureTrack(
  lead: { id: string; organizationId: string },
  { step = 0, dueAt = new Date(Date.now() + 10 * DAY), done = 0, ownerId = null as string | null, variant = null as TrackVariant, status = "active" as "active" | "replaced" } = {},
) {
  const [track] = await db()
    .insert(leadTracks)
    .values({ leadId: lead.id, kind: "nurture", variant, status, dayOne: addDays(easternDate(), -40), stepIndex: step })
    .returning();
  for (let index = 0; index < done; index++) {
    const def = trackStep("nurture", variant, index)!;
    await db().insert(tasks).values({
      leadId: lead.id,
      organizationId: lead.organizationId,
      ownerId,
      type: def.taskType,
      title: def.title,
      dueAt: new Date(Date.now() - (done - index) * 30 * DAY),
      status: "done",
      completedAt: new Date(Date.now() - (done - index) * 30 * DAY),
      trackId: track.id,
      trackStep: index,
    });
  }
  if (status !== "active") return { track, task: null };
  const def = trackStep("nurture", variant, step)!;
  const [task] = await db()
    .insert(tasks)
    .values({
      leadId: lead.id,
      organizationId: lead.organizationId,
      ownerId,
      type: def.taskType,
      title: def.title,
      dueAt,
      trackId: track.id,
      trackStep: step,
    })
    .returning();
  return { track, task };
}

function row(list: NurtureList, leadId: string) {
  return list.rows.find((r) => r.lead.id === leadId);
}

const leadIds = (list: NurtureList) => list.rows.map((r) => r.lead.id);

beforeAll(async () => {
  session.db = db();
  await db()
    .insert(users)
    .values([
      { email: "waleed@properlypr.com", name: "Waleed", role: "admin", status: "approved" },
      { email: "sehar@properlypr.com", name: "Sehar", role: "rep", status: "approved" },
      { email: "eman@properlypr.com", name: "Eman", role: "rep", status: "approved" },
    ]);
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = sehar;
});

// --- The query in the URL and the small rules ------------------------------------------

describe("the page's query and pure rules", () => {
  it("reads the URL: the owner (a user id or unassigned) and the limit, dropping anything else", () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    expect(parseNurtureQuery({})).toEqual({ owner: null, limit: NURTURE_PAGE_SIZE });
    expect(parseNurtureQuery({ owner: id.toUpperCase(), limit: "150" })).toEqual({ owner: id, limit: 200 });
    expect(parseNurtureQuery({ owner: "Unassigned", limit: "99999" })).toEqual({ owner: NURTURE_UNASSIGNED, limit: 1000 });
    expect(parseNurtureQuery({ owner: "<script>", limit: "-3" })).toEqual({ owner: null, limit: NURTURE_PAGE_SIZE });
    expect(parseNurtureQuery(new URLSearchParams(`owner=${id}`))).toEqual({ owner: id, limit: NURTURE_PAGE_SIZE });
    expect(parseNurtureQuery({ owner: [id, "unassigned"] }).owner).toBe(id);
  });

  it("writes the URL back, leaving out the defaults", () => {
    expect(nurtureHref({})).toBe("/nurture");
    expect(nurtureHref({ owner: NURTURE_UNASSIGNED, limit: NURTURE_PAGE_SIZE })).toBe("/nurture?owner=unassigned");
    expect(nurtureHref({ owner: null, limit: 300 })).toBe("/nurture?limit=300");
  });

  it("picks the newest contact of any kind, and nothing when there is none", () => {
    expect(newestContact({ call: null, email_sent: null, email_received: null, instantly_email: null, outcome: null })).toBeNull();
    expect(
      newestContact({
        call: new Date("2026-10-01T10:00:00Z"),
        email_sent: "2026-11-02T10:00:00.000Z",
        email_received: null,
        instantly_email: new Date("2026-09-01T10:00:00Z"),
        outcome: new Date("2026-11-01T10:00:00Z"),
      }),
    ).toEqual({ kind: "email_sent", at: "2026-11-02T10:00:00.000Z" });
    // A tie goes to the first kind (a call logged with its outcome reads as the call).
    const at = new Date("2026-11-01T10:00:00Z");
    expect(newestContact({ call: at, email_sent: null, email_received: null, instantly_email: null, outcome: at })?.kind).toBe("call");
    expect(newestContact({ call: "not a date", email_sent: null, email_received: null, instantly_email: null, outcome: null })).toBeNull();
  });

  it("counts as a built section in the sidebar", () => {
    expect(isBuilt(getSection("nurture"))).toBe(true);
  });

  it("says dates and counts in words, in Pakistan days", () => {
    // 8 PM UTC on Dec 2 is already Dec 3 in Pakistan.
    expect(formatPktDay("2026-12-02T20:00:00Z")).toBe("Dec 3, 2026");
    const now = "2026-12-31T08:00:00Z";
    expect(daysAgoText("2026-12-31T01:00:00Z", now)).toBe("today");
    expect(daysAgoText("2026-12-30T08:00:00Z", now)).toBe("yesterday");
    expect(daysAgoText("2026-10-02T08:00:00Z", now)).toBe("90 days ago");
    expect(daysAgoText("2027-01-02T08:00:00Z", now)).toBe("today");
    expect([0, 1, 4].map(checkInsText)).toEqual(["No check-ins yet", "1 check-in", "4 check-ins"]);
  });
});

// --- Which leads (rule 1) -------------------------------------------------------------

describe("which leads are listed (rule 1)", () => {
  it("lists only leads whose status is Nurture, leaving out Trash", async () => {
    const nurture = await makeLead({ repId: sehar.id });
    const interested = await makeLead({ repId: sehar.id, status: "interested" });
    const notInterested = await makeLead({ repId: sehar.id, status: "not_interested" });
    const trashed = await makeLead({ repId: sehar.id, deleted: true });
    const orgTrashed = await makeLead({ repId: sehar.id, orgDeleted: true });
    // A running nurture track on a lead that has since left Nurture doesn't put it on the page.
    await nurtureTrack(interested.lead, { ownerId: sehar.id });

    const list = await listNurture();
    expect(leadIds(list)).toContain(nurture.lead.id);
    for (const other of [interested, notInterested, trashed, orgTrashed]) expect(leadIds(list)).not.toContain(other.lead.id);
    expect(list.rows.every((r) => r.lead.organizationName && r.lead.id)).toBe(true);
  });

  it("shows a rep their own and unassigned leads, never another rep's; admins see everyone's", async () => {
    const own = await makeLead({ repId: sehar.id });
    const unassigned = await makeLead({ repId: null });
    const others = await makeLead({ repId: eman.id });

    session.user = sehar;
    const mine = await listNurture();
    expect(mine.scope).toBe("mine");
    expect(leadIds(mine)).toEqual(expect.arrayContaining([own.lead.id, unassigned.lead.id]));
    expect(leadIds(mine)).not.toContain(others.lead.id);
    // A rep can't reach another rep's leads through the owner filter.
    const sneaky = await listNurture({ owner: eman.id });
    expect(sneaky.owner).toBeNull();
    expect(leadIds(sneaky)).not.toContain(others.lead.id);

    session.user = eman;
    expect(leadIds(await listNurture())).not.toContain(own.lead.id);

    session.user = admin;
    const everyone = await listNurture();
    expect(everyone.scope).toBe("everyone");
    expect(leadIds(everyone)).toEqual(expect.arrayContaining([own.lead.id, unassigned.lead.id, others.lead.id]));
  });

  it("lets an admin filter by owner: one rep, or unassigned; an unknown id is ignored", async () => {
    const seharLead = await makeLead({ repId: sehar.id });
    const emanLead = await makeLead({ repId: eman.id });
    const unassigned = await makeLead({ repId: null });
    session.user = admin;

    const forEman = await listNurture({ owner: eman.id });
    expect(forEman.owner).toEqual({ id: eman.id, name: "Eman" });
    expect(leadIds(forEman)).toContain(emanLead.lead.id);
    expect(forEman.rows.every((r) => r.lead.assignedRepId === eman.id)).toBe(true);
    expect(forEman.total).toBe(forEman.rows.length);

    const none = await listNurture({ owner: NURTURE_UNASSIGNED });
    expect(none.owner).toEqual({ id: NURTURE_UNASSIGNED, name: "Unassigned" });
    expect(leadIds(none)).toContain(unassigned.lead.id);
    expect(none.rows.every((r) => r.lead.assignedRepId === null && r.lead.ownerName === null)).toBe(true);

    const unknown = await listNurture({ owner: "00000000-0000-4000-8000-0000000000ff" });
    expect(unknown.owner).toBeNull();
    expect(leadIds(unknown)).toEqual(expect.arrayContaining([seharLead.lead.id, emanLead.lead.id, unassigned.lead.id]));
  });

  it("refuses someone who isn't signed in", async () => {
    session.user = null;
    await expect(listNurture()).rejects.toThrow(/sign-in/);
  });
});

// --- The columns (rule 1) --------------------------------------------------------------

describe("each row's columns (rule 1)", () => {
  it("has the organization, person, owner, the engine's open check-in and its date, and the check-ins done", async () => {
    const { lead, org, name } = await makeLead({ repId: sehar.id, status: "interested" });
    session.user = sehar;
    // The real path: Nurture logged with a note starts the nurture track (3.7a-1): Day 31 first.
    await changeLeadStatus(lead.id, "nurture", "Bad timing, budget opens in spring");

    let list = await listNurture();
    let r = row(list, lead.id)!;
    expect(r.lead).toMatchObject({ organizationId: org.id, organizationName: name, personName: "Maria López", ownerName: "Sehar", assignedRepId: sehar.id });
    expect(r.nextCheckIn).toMatchObject({ title: "Nurture: Call and email after 30 days", stepOwnerName: "Sehar" });
    const [open] = await db().select().from(tasks).where(and(eq(tasks.leadId, lead.id), eq(tasks.status, "open")));
    expect(r.nextCheckIn!.taskId).toBe(open.id);
    expect(r.nextCheckIn!.dueAt).toBe(open.dueAt.toISOString());
    expect(r.checkInsDone).toBe(0);
    // The outcome is the last contact.
    expect(r.lastContact?.kind).toBe("outcome");

    // Completing the check-in on the lead (not from this page): one done, the 60-day one next.
    await completeTask(open.id);
    list = await listNurture();
    r = row(list, lead.id)!;
    expect(r.checkInsDone).toBe(1);
    expect(r.nextCheckIn?.title).toBe("Nurture: Call and email after 60 days");
    expect(r.nextCheckIn!.taskId).not.toBe(open.id);
  });

  it("counts done check-ins of every nurture track the lead has had, and only done ones", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    // The 30/60-day cadence with one done, replaced by the 90-day one (Not interested) with two done.
    await nurtureTrack(lead, { status: "replaced", done: 1, ownerId: sehar.id });
    await nurtureTrack(lead, { step: 2, done: 2, ownerId: sehar.id, variant: "after_not_interested" });
    // A cancelled nurture step and a done step of another track don't count.
    const def = trackStep("nurture", null, 0)!;
    await db().insert(tasks).values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: sehar.id, type: def.taskType, title: def.title, dueAt: new Date(), status: "cancelled", cancelledAt: new Date() });
    const [other] = await db().insert(leadTracks).values({ leadId: lead.id, kind: "no_answer", status: "finished", dayOne: easternDate() }).returning();
    await db().insert(tasks).values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: sehar.id, type: "call_back", title: "No answer: Day 3 call", dueAt: new Date(), status: "done", trackId: other.id, trackStep: 0 });

    const r = row(await listNurture(), lead.id)!;
    expect(r.checkInsDone).toBe(3);
    expect(r.nextCheckIn?.title).toBe("Nurture: Call and email, every 90 days");
  });

  it("shows no check-in when no nurture track is running (a stopped track's step, another track's step)", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    // An open task of another kind isn't a check-in.
    const [other] = await db().insert(leadTracks).values({ leadId: lead.id, kind: "callback", dayOne: easternDate() }).returning();
    await db().insert(tasks).values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: sehar.id, type: "call_back", title: "Callback requested: Day 3", dueAt: new Date(), trackId: other.id, trackStep: 1 });
    await db().insert(tasks).values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: sehar.id, type: "custom", title: "Send the brochure", dueAt: new Date() });
    const r = row(await listNurture(), lead.id)!;
    expect(r.nextCheckIn).toBeNull();
    expect(r.checkInsDone).toBe(0);
    expect(r.lastContact).toBeNull();
  });

  it("names an unassigned lead's step owner (who logged the outcome)", async () => {
    const { lead } = await makeLead({ repId: null });
    await nurtureTrack(lead, { ownerId: eman.id });
    session.user = admin;
    const r = row(await listNurture(), lead.id)!;
    expect(r.lead.ownerName).toBeNull();
    expect(r.nextCheckIn?.stepOwnerName).toBe("Eman");
  });
});

// --- Last contact (rule 1) ---------------------------------------------------------------

describe("the last contact (rule 1)", () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  async function history(leadId: string, values: Partial<typeof leadStatusHistory.$inferInsert> & { createdAt: Date }) {
    await db()
      .insert(leadStatusHistory)
      .values({ leadId, kind: "status_change", fromStatus: "interested", toStatus: "nurture", source: "manual", ...values });
  }

  it("is the newest call, email sent, email received, Instantly email or outcome logged", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const at = (leadId: string) => listNurture().then((list) => row(list, leadId)!.lastContact);

    const logged = ago(50);
    await history(lead.id, { note: "Not now, call in spring", changedById: sehar.id, logsOutcome: true, createdAt: logged });
    expect(await at(lead.id)).toEqual({ kind: "outcome", at: logged.toISOString() });

    await db().insert(calls).values({ source: "justcall", justcallCallId: `nu${++callIds}`, direction: "outgoing", leadId: lead.id, matchStatus: "matched", startedAt: ago(40) });
    expect((await at(lead.id))?.kind).toBe("call");

    await db().insert(leadEmailMessages).values({ leadId: lead.id, direction: "out", source: "instantly", messageAt: ago(35) });
    expect((await at(lead.id))?.kind).toBe("instantly_email");

    await db().insert(leadEmails).values({ leadId: lead.id, sentById: sehar.id, fromEmail: "hunza.k@properlypr.com", toEmail: "maria@example.org", subject: "Checking in", gmailMessageId: unique("gm"), sentAt: ago(30) });
    expect((await at(lead.id))?.kind).toBe("email_sent");

    const received = ago(20);
    await db().insert(receivedEmails).values({ gmailMessageId: unique("gm"), gmailThreadId: unique("th"), leadId: lead.id, fromEmail: "maria@example.org", receivedAt: received, matchedBy: "address" });
    expect(await at(lead.id)).toEqual({ kind: "email_received", at: received.toISOString() });

    // An older contact doesn't win over a newer one.
    await db().insert(calls).values({ source: "justcall", justcallCallId: `nu${++callIds}`, leadId: lead.id, matchStatus: "matched", startedAt: ago(60) });
    expect((await at(lead.id))?.kind).toBe("email_received");
  });

  it("leaves out what isn't contact: a status change that logged no outcome (Undo, Instantly), the CRM's own rows, imports, notes, auto-replies", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    // Unit 3.7e: a status row counts by whether its change logged an outcome (`logs_outcome`), not by its note.
    await history(lead.id, { note: null, changedById: sehar.id, createdAt: ago(5) });
    await history(lead.id, { note: "Put back by Undo", changedById: sehar.id, createdAt: ago(5) });
    await history(lead.id, { note: "Replied: not now", source: "instantly", actorLabel: "Instantly", createdAt: ago(5) });
    await history(lead.id, { note: "CRM (automatic): Nurture follow-up started.", kind: "track_started", source: "crm", createdAt: ago(4) });
    await history(lead.id, { note: "Imported", source: "import", createdAt: ago(3) });
    await history(lead.id, { note: "Left a sticky note", kind: "note", changedById: sehar.id, createdAt: ago(2) });
    await db().insert(leadEmailMessages).values({ leadId: lead.id, direction: "in", source: "instantly", messageAt: ago(1), isAutoReply: true });
    expect(row(await listNurture(), lead.id)!.lastContact).toBeNull();

    // A JustCall disposition is an outcome, note or not; so is a person's, even after their account was removed.
    const disposition = ago(9);
    await history(lead.id, { note: null, source: "justcall", logsOutcome: true, createdAt: disposition });
    expect(row(await listNurture(), lead.id)!.lastContact).toEqual({ kind: "outcome", at: disposition.toISOString() });
    const removed = ago(8);
    await history(lead.id, { note: null, changedById: null, source: "manual", logsOutcome: true, createdAt: removed });
    expect(row(await listNurture(), lead.id)!.lastContact).toEqual({ kind: "outcome", at: removed.toISOString() });
    // A call that never started (only its created time) still counts, at that time.
    await db().insert(calls).values({ source: "justcall", justcallCallId: `nu${++callIds}`, leadId: lead.id, matchStatus: "matched" });
    expect(row(await listNurture(), lead.id)!.lastContact?.kind).toBe("call");
  });
});

describe("the last contact through the real status paths (unit 3.7e, follow-up.md 1a)", () => {
  it("Nurture chosen with no note is the outcome logged; Undo putting Nurture back is not", async () => {
    session.user = sehar;
    const { lead } = await makeLead({ repId: sehar.id, status: "interested" });
    await changeLeadStatus(lead.id, "nurture");
    const [logged] = await db()
      .select()
      .from(leadStatusHistory)
      .where(and(eq(leadStatusHistory.leadId, lead.id), eq(leadStatusHistory.toStatus, "nurture"), eq(leadStatusHistory.kind, "status_change")));
    expect(logged).toMatchObject({ note: null, source: "manual", logsOutcome: true });
    expect(row(await listNurture(), lead.id)!.lastContact).toEqual({ kind: "outcome", at: logged.createdAt.toISOString() });
    // The check-ins started too (rule 1a), so the page has its next check-in.
    expect(row(await listNurture(), lead.id)!.nextCheckIn?.title).toBe("Nurture: Call and email after 30 days");

    // A lead put back in Nurture by Undo (here: no track, so nothing changed) has no outcome logged.
    const { lead: undone } = await makeLead({ repId: sehar.id, status: "requested_more_info" });
    await changeLeadStatus(undone.id, "nurture", null, null, null, { undo: true });
    const r = row(await listNurture(), undone.id)!;
    expect(r.lastContact).toBeNull();
    expect(r.nextCheckIn).toBeNull();
  });
});

// --- Order and overdue (rule 2) ---------------------------------------------------------

describe("the order (rule 2)", () => {
  it("is soonest check-in first, overdue ones at the top, leads with none running last", async () => {
    const tag = unique("Order");
    const later = await makeLead({ repId: eman.id, name: `${tag} C later` });
    const overdue = await makeLead({ repId: eman.id, name: `${tag} D overdue` });
    const none = await makeLead({ repId: eman.id, name: `${tag} A none` });
    const soon = await makeLead({ repId: eman.id, name: `${tag} B soon` });
    await nurtureTrack(later.lead, { dueAt: new Date(Date.now() + 60 * DAY), ownerId: eman.id });
    await nurtureTrack(overdue.lead, { dueAt: new Date(Date.now() - 3 * DAY), ownerId: eman.id });
    await nurtureTrack(soon.lead, { dueAt: new Date(Date.now() + 2 * DAY), ownerId: eman.id });

    session.user = eman;
    const list = await listNurture();
    const mine = leadIds(list).filter((id) => [later, overdue, none, soon].some((l) => l.lead.id === id));
    expect(mine).toEqual([overdue.lead.id, soon.lead.id, later.lead.id, none.lead.id]);
    // Every lead with a check-in comes before every lead without one.
    const firstNone = list.rows.findIndex((r) => r.nextCheckIn === null);
    expect(list.rows.slice(firstNone).every((r) => r.nextCheckIn === null)).toBe(true);
    const dues = list.rows.filter((r) => r.nextCheckIn).map((r) => r.nextCheckIn!.dueAt);
    expect(dues).toEqual([...dues].sort());
    // The server's time comes with the list, so the screen can tell overdue apart before its own clock starts.
    expect(Math.abs(new Date(list.now).getTime() - Date.now())).toBeLessThan(60_000);
  });

  it("lists at most `limit` leads, soonest first, with the total of all", async () => {
    await db().insert(users).values({ email: "limit.rep@properlypr.com", name: "Limit Rep", role: "rep", status: "approved" });
    const rep = await userByEmail(db(), "limit.rep@properlypr.com");
    for (let i = 0; i < 3; i++) {
      const { lead } = await makeLead({ repId: rep.id });
      await nurtureTrack(lead, { dueAt: new Date(Date.now() + (i + 1) * DAY), ownerId: rep.id });
    }
    const list = await loadNurture(db(), { id: admin.id, role: "admin" }, { owner: rep.id, limit: 2 });
    expect(list.rows).toHaveLength(2);
    expect(list.total).toBe(3);
    expect(list.limit).toBe(2);
  });
});

// --- Read-only (rules 3 and 4) ----------------------------------------------------------

describe("nothing changes from the page (rules 3 and 4)", () => {
  it("listing writes nothing: no lead, task, track or timeline row changes", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    await nurtureTrack(lead, { dueAt: new Date(Date.now() - DAY), done: 1, ownerId: sehar.id });
    const snapshot = async () => ({
      leads: await db().select({ id: leads.id, version: leads.version, status: leads.status, updatedAt: leads.updatedAt }).from(leads),
      tasks: await db().select({ id: tasks.id, status: tasks.status, dueAt: tasks.dueAt, updatedAt: tasks.updatedAt }).from(tasks),
      tracks: await db().select({ id: leadTracks.id, status: leadTracks.status, stepIndex: leadTracks.stepIndex }).from(leadTracks),
      history: (await db().select({ id: leadStatusHistory.id }).from(leadStatusHistory)).length,
    });
    const before = await snapshot();
    session.user = sehar;
    await listNurture();
    session.user = admin;
    await listNurture({ owner: sehar.id });
    expect(await snapshot()).toEqual(before);
  });
});
