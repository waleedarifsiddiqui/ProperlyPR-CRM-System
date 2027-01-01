import { and, eq, isNull } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { leadDialerCampaigns, leadStatusHistory, leadTracks, leads, outreachLog, reviewItems, tasks } from "@/db/schema";
import { DECISION_PAGE_SIZE, EMPTY_DECISION_QUERY, nextAfter, parseDecisionQuery, type DecisionQuery } from "@/lib/decision-list";
import { EMPTY_QUERY, leadQueryToParams, matchesQuery, parseLeadQuery, type LeadQuery } from "@/lib/lead-query";
import { ConflictError } from "@/server/errors";
import {
  closeDecision,
  countDecisionReasons,
  decisionOrder,
  getDecisionSummary,
  loadDecisions,
  recoverStep,
  scheduleDecision,
  summariseAttempts,
} from "@/server/decision-list";
import { DECISION_SCENARIO_NOW, scenarioId, seedDecisionScenario, seedFirstCallsScenario, type DecisionScenario } from "@/server/decision-scenario";
import { assignRep, changeLeadStatus, changeLeadStatusReporting, getLead, listLeads, markLeadDoNotCall } from "@/server/leads";
import { listReviewItems } from "@/server/review";
import { loadTodayWork } from "@/server/today-work";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2; checks 2A-2F, the
 * service and database half): "Leads needing a decision" against a fresh
 * in-memory database holding only the "decision-list" scenario (49 leads
 * without a next step plus 13 controls), at the Working rules' clock,
 * January 1, 2027, 11:50 AM ET. The browser half is
 * tests/e2e/decision-list.spec.ts.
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

const NOW = new Date(DECISION_SCENARIO_NOW);
const JAN2_11AM = "2027-01-02T11:00";
const JAN2_11AM_UTC = "2027-01-02T16:00:00.000Z";

const db = setupTestDb();

async function as(email: string) {
  session.db = db();
  session.user = await userByEmail(db(), email);
  return session.user;
}

function q(partial: Partial<DecisionQuery> = {}): DecisionQuery {
  return { ...EMPTY_DECISION_QUERY, ...partial };
}

async function decisions(email: string, partial: Partial<DecisionQuery> = {}) {
  const user = await as(email);
  return loadDecisions(db(), user, q(partial), NOW);
}

/** The Organizations table's count for a query (the Overview's "No next step" list and its reason filter). */
async function orgTotal(email: string, partial: Partial<LeadQuery>): Promise<number> {
  await as(email);
  return (await listLeads({ ...EMPTY_QUERY, ...partial }, { now: NOW })).total;
}

async function openTasks(leadId: string) {
  return db().select().from(tasks).where(and(eq(tasks.leadId, leadId), eq(tasks.status, "open")));
}

function key(): string {
  return crypto.randomUUID();
}

let sc: DecisionScenario;
const lead = (label: string) => sc.leads[label];

beforeAll(async () => {
  session.db = db();
  sc = await seedDecisionScenario(db(), { key: "8.2" });
});

describe("the scenario is deterministic (2A fixture)", () => {
  it("derives the same ids from the same key, and different ids from another key", () => {
    expect(scenarioId("8.2", "lead:ATT-A01")).toBe(lead("ATT-A01"));
    expect(scenarioId("8.2", "lead:ATT-A01")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(scenarioId("other", "lead:ATT-A01")).not.toBe(lead("ATT-A01"));
  });
});

describe("2A: the 49 rows, the 38, and each rep's own list", () => {
  it("the Overview's No next step is exactly the 49, in six reasons 38 / 3 / 2 / 2 / 1 / 3", async () => {
    expect(await orgTotal(sc.manager.email, { noNextStep: true })).toBe(49);
    await as(sc.manager.email);
    const counts = await countDecisionReasons({ ...EMPTY_QUERY, noNextStep: true }, { at: NOW });
    expect(counts.total).toBe(49);
    expect(counts.byReason).toMatchObject({ attempted: 38, stale_step: 3, no_owner: 2, review_item: 2, stale_agreement: 1, nurture: 3 });
    expect(counts.byReason.no_open_step + counts.byReason.no_phone + counts.byReason.interested + counts.byReason.unknown).toBe(0);
  });

  it("Previously called lists exactly the 38 distinct ids, as the manager; none of the 13 controls", async () => {
    const expected = [...sc.groups.attemptedA, ...sc.groups.attemptedB].map(lead).sort();
    const page = await listLeads({ ...EMPTY_QUERY, noNextStep: true, reason: "attempted" }, { now: NOW });
    expect(page.total).toBe(38);
    expect(page.rows.map((r) => r.id).sort()).toEqual(expected);
    expect(new Set(page.rows.map((r) => r.id)).size).toBe(38);
    const list = await decisions(sc.manager.email, { owner: "all", reason: "attempted" });
    expect(list.total).toBe(38);
    expect(list.rows.map((r) => r.leadId).sort()).toEqual(expected);
    const everything = await decisions(sc.manager.email, { owner: "all" });
    const controls = new Set(sc.groups.controls.map(lead));
    expect(everything.total).toBe(49);
    expect(everything.rows.some((r) => controls.has(r.leadId))).toBe(false);
  });

  it("rep A's personal list is 20 and rep B's 18; neither sees the other's (no leakage), whatever they ask for", async () => {
    const a = await decisions(sc.repA.email, { reason: "attempted" });
    expect(a.owner).toBe("me");
    expect(a.total).toBe(20);
    expect(a.rows.map((r) => r.leadId).sort()).toEqual(sc.groups.attemptedA.map(lead).sort());
    const b = await decisions(sc.repB.email, { reason: "attempted", owner: "all" });
    expect(b.owner).toBe("me");
    expect(b.total).toBe(18);
    expect(b.rows.map((r) => r.leadId).sort()).toEqual(sc.groups.attemptedB.map(lead).sort());
    expect(b.owners).toBeNull();
    // Asking for rep A's leads as rep B still gives B's own.
    const sneaky = await decisions(sc.repB.email, { owner: sc.repA.id });
    expect(sneaky.rows.every((r) => r.ownerId === sc.repB.id)).toBe(true);
    // Today's card counts the same.
    await as(sc.repA.email);
    expect((await getDecisionSummary({ at: NOW })).counts.byReason.attempted).toBe(20);
    await as(sc.repB.email);
    expect((await getDecisionSummary({ at: NOW, everyone: true })).counts.byReason.attempted).toBe(18);
  });

  it("the manager chooses Everyone, a rep, or Unassigned; the read-only preview totals by owner and reason", async () => {
    expect((await decisions(sc.manager.email, { owner: sc.repA.id, reason: "attempted" })).total).toBe(20);
    expect((await decisions(sc.manager.email, { owner: "unassigned" })).rows.map((r) => r.leadId).sort()).toEqual(sc.groups.noOwner.map(lead).sort());
    const page = await decisions(sc.manager.email, { owner: "all" });
    const byOwner = Object.fromEntries((page.owners ?? []).map((o) => [o.ownerId ?? "unassigned", o]));
    expect(byOwner[sc.repA.id].byReason).toMatchObject({ attempted: 20, stale_step: 2, review_item: 1, nurture: 2 });
    expect(byOwner[sc.repB.id].byReason).toMatchObject({ attempted: 18, stale_step: 1, review_item: 1, stale_agreement: 1, nurture: 1 });
    expect(byOwner.unassigned.byReason.no_owner).toBe(2);
    expect(byOwner[sc.repA.id].total + byOwner[sc.repB.id].total + byOwner.unassigned.total).toBe(49);
  });

  it("search and sort by last contact", async () => {
    const found = await decisions(sc.repA.email, { q: "ATT-A07" });
    expect(found.rows.map((r) => r.leadId)).toEqual([lead("ATT-A07")]);
    const asc = await decisions(sc.repA.email, { reason: "attempted", sort: "last_contact", dir: "asc" });
    const times = asc.rows.map((r) => Date.parse(r.lastContactAt!));
    expect(times).toEqual([...times].sort((x, y) => x - y));
    const desc = await decisions(sc.repA.email, { reason: "attempted", sort: "last_contact", dir: "desc" });
    expect(desc.rows.map((r) => r.leadId)).toEqual([...asc.rows.map((r) => r.leadId)].reverse());
  });

  it("each row matches the underlying records: reason, owner, last attempt apart from assignment, outcome or Outcome unknown, the source", async () => {
    const page = await decisions(sc.manager.email, { owner: "all", reason: "attempted" });
    const byLabel = (label: string) => page.rows.find((r) => r.leadId === lead(label))!;
    // A previously contacted lead still labeled New (a No answer logged on the timeline, then reset to New).
    const timelineOnly = page.rows.find((r) => r.lastSource === "logged_outcome" && r.status === "new")!;
    expect(timelineOnly.lastOutcome).toBe("No answer");
    const detail = await getLead(timelineOnly.leadId);
    expect(detail.status).toBe("new");
    expect(detail.timeline.some((e) => e.kind === "status_change" && e.toStatus === "no_answer")).toBe(true);
    // A call with no disposition: Outcome unknown, never invented.
    const unknown = page.rows.filter((r) => r.lastOutcome === "Outcome unknown");
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.every((r) => r.lastSource === "justcall_call")).toBe(true);
    // A call started from the CRM plus JustCall's records of the same call: one attempt, with its disposition.
    const duplicate = page.rows.find((r) => r.sameAttemptRecords === 2)!;
    expect(duplicate.attempts).toBe(1);
    expect(duplicate.lastOutcome).toBe("Voicemail");
    // Last attempted is not when it was assigned.
    const a01 = byLabel("ATT-A01");
    expect(a01.ownerName).toBe(sc.repA.name);
    expect(a01.assignedAt).not.toBeNull();
    expect(a01.lastContactAt).not.toBe(a01.assignedAt);
    expect(Date.parse(a01.assignedAt!)).toBeLessThan(Date.parse(a01.lastContactAt!));
  });

  it("the other groups show their promise, restriction and repair", async () => {
    const page = await decisions(sc.manager.email, { owner: "all" });
    const row = (label: string) => page.rows.find((r) => r.leadId === lead(label))!;
    expect(row("OS1").recoverable).toEqual({ title: "Day 3 follow-up call", dueDate: "2026-12-28" });
    expect(row("OS1").notices.map((n) => n.text).join(" ")).toContain("was due Dec 28, 2026");
    expect(row("SA1").notices.map((n) => n.text).join(" ")).toMatch(/Agreed time Dec 30, 2026, 2:30 PM ET has passed; no task is open for it, and nothing says it happened/);
    expect(row("RI1").reviewItem).toMatchObject({ reason: "duplicate_phone" });
    expect(row("RI2").reviewItem).toMatchObject({ reason: "email_bounced" });
    expect(row("NU1").notices.map((n) => n.text).join(" ")).toContain("paused until the new budget year");
    expect(row("NU1").notices.map((n) => n.text).join(" ")).toContain("Nurture decision: Not interested");
    expect(row("NU1").notices.map((n) => n.text).join(" ")).toContain("Policy:");
    expect(row("NO1").ownerId).toBeNull();
  });
});

describe("the Organizations filter (?reason=) agrees with the server in the browser and survives the URL", () => {
  it("parses and writes ?reason=, and matchesQuery mirrors the SQL", async () => {
    const parsed = parseLeadQuery(new URLSearchParams("next=none&reason=attempted"));
    expect(parsed.reason).toBe("attempted");
    expect(leadQueryToParams(parsed).toString()).toBe("next=none&reason=attempted");
    expect(parseLeadQuery(new URLSearchParams("reason=bogus")).reason).toBeNull();
    await as(sc.manager.email);
    const page = await listLeads({ ...EMPTY_QUERY, batch: sc.batchId, sort: "organization" }, { now: NOW });
    for (const summary of page.rows) {
      const inSql = (await listLeads({ ...EMPTY_QUERY, reason: "attempted", q: summary.organizationName }, { now: NOW })).rows.some((r) => r.id === summary.id);
      expect(matchesQuery(summary, { ...EMPTY_QUERY, reason: "attempted" }, "2027-01-01", NOW)).toBe(inSql);
    }
  });

  it("parses the decision list's URL", () => {
    expect(parseDecisionQuery(new URLSearchParams("owner=me&reason=stale_step&sort=organization&dir=desc&page=2"))).toEqual({
      owner: "me",
      reason: "stale_step",
      q: "",
      sort: "organization",
      dir: "desc",
      page: 2,
    });
    expect(parseDecisionQuery(new URLSearchParams("owner=<script>&reason=x")).owner).toBeNull();
  });
});

describe("attempts are counted once per interaction", () => {
  it("records within two minutes are one attempt; a later one is another", () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 15, m));
    const summary = summariseAttempts([
      { at: at(0), source: "crm_call", outcome: null },
      { at: at(1), source: "justcall_call", outcome: "Voicemail" },
      { at: at(30), source: "justcall_call", outcome: null },
    ]);
    expect(summary).toMatchObject({ attempts: 2, lastOutcome: "Outcome unknown", lastSource: "justcall_call", sameAttemptRecords: 0 });
    expect(summariseAttempts([])).toMatchObject({ attempts: 0, lastContactAt: null, lastOutcome: "Outcome unknown" });
  });

  it("Save and next moves on once, in the original order", () => {
    expect(nextAfter(["a", "b", "c"], "a", new Set(["a"]))).toBe("b");
    expect(nextAfter(["a", "b", "c"], "c", new Set(["c"]))).toBe("b");
    expect(nextAfter(["a", "b", "c"], "c", new Set(["c"]), "d")).toBe("d");
    expect(nextAfter(["a"], "a", new Set(["a"]))).toBeNull();
  });
});

describe("2B: work the list (38 → 37 → 36)", () => {
  it("scheduling one for Jan 2, 11 AM ET makes one open task for A; A 20 → 19, the team 38 → 37, No next step 49 → 48", async () => {
    const target = lead("ATT-A01");
    await as(sc.repA.email);
    const before = await loadDecisions(db(), session.user!, q({ reason: "attempted" }), NOW);
    const result = await scheduleDecision(target, { channel: "call", due: JAN2_11AM, requestKey: key(), expectedReason: "attempted" }, { at: NOW });
    expect(result.replayed).toBe(false);
    const open = await openTasks(target);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ ownerId: sc.repA.id, type: "follow_up", title: "Follow-up call" });
    expect(open[0].dueAt.toISOString()).toBe(JAN2_11AM_UTC);
    // The next eligible row, in the original order, is the one after it.
    const after = await loadDecisions(db(), session.user!, q({ reason: "attempted" }), NOW);
    expect(after.total).toBe(19);
    expect(nextAfter(before.rows.map((r) => r.leadId), target, new Set([target]))).toBe(after.rows[before.rows.findIndex((r) => r.leadId === target)]?.leadId ?? null);
    expect(await orgTotal(sc.manager.email, { noNextStep: true, reason: "attempted" })).toBe(37);
    expect(await orgTotal(sc.manager.email, { noNextStep: true })).toBe(48);
    // The decision, its actor, the prior state and the task are on the timeline; the status is still New.
    const [row] = await db()
      .select()
      .from(leadStatusHistory)
      .where(and(eq(leadStatusHistory.leadId, target), eq(leadStatusHistory.kind, "note")));
    expect(row.changedById).toBe(sc.repA.id);
    expect(row.note).toContain("Decision: scheduled a follow-up call for Jan 2, 2027 at 11:00 AM ET, for Rep A 8.2.");
    expect(row.note).toContain("Resolved: Previously called · Nothing scheduled (was Review, status New).");
    const [stored] = await db().select({ status: leads.status }).from(leads).where(eq(leads.id, target));
    expect(stored.status).toBe("new");
  });

  it("the lead is future work now, and Today surfaces it once at its due time", async () => {
    const target = lead("ATT-A01");
    const user = await as(sc.repA.email);
    const early = await loadTodayWork(db(), user, { now: NOW });
    const rowsEarly = Object.values(early.sections).flat().filter((r) => r.lead.id === target);
    expect(rowsEarly).toHaveLength(0);
    const due = await loadTodayWork(db(), user, { now: new Date(JAN2_11AM_UTC) });
    const rowsDue = Object.values(due.sections).flat().filter((r) => r.lead.id === target);
    expect(rowsDue).toHaveLength(1);
    expect(rowsDue[0].dueAt).toBe(JAN2_11AM_UTC);
  });

  it("closing a second with a reason goes through the outcome rules; 37 → 36 and 48 → 47", async () => {
    const target = lead("ATT-A02");
    await as(sc.repA.email);
    const result = await closeDecision(target, { status: "closed_for_now", reason: "Merged with their parent organization", requestKey: key(), expectedReason: "attempted" }, { at: NOW });
    expect(result.replayed).toBe(false);
    const detail = await getLead(target);
    expect(detail.status).toBe("closed_for_now");
    const closing = detail.timeline.find((e) => e.kind === "status_change" && e.toStatus === "closed_for_now")!;
    expect(closing.note).toContain("Closed with reason: Merged with their parent organization");
    expect(await orgTotal(sc.manager.email, { noNextStep: true, reason: "attempted" })).toBe(36);
    expect(await orgTotal(sc.manager.email, { noNextStep: true })).toBe(47);
    expect((await decisions(sc.repA.email, { reason: "attempted" })).rows.some((r) => r.leadId === target)).toBe(false);
  });

  it("a reason is required to close, and a refused save writes nothing", async () => {
    const target = lead("ATT-A03");
    await as(sc.repA.email);
    const before = await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, target));
    await expect(closeDecision(target, { status: "closed_for_now", reason: " ", requestKey: key() }, { at: NOW })).rejects.toThrow(/Say why/);
    await expect(scheduleDecision(target, { channel: "call", due: "2026-12-31T11:00", requestKey: key() }, { at: NOW })).rejects.toThrow(/after now/);
    // Cancel is the browser dropping the draft: no request, so nothing changes.
    expect(await db().select().from(leadStatusHistory).where(eq(leadStatusHistory.leadId, target))).toHaveLength(before.length);
    expect(await openTasks(target)).toHaveLength(0);
    expect((await decisions(sc.repA.email, { reason: "attempted" })).total).toBe(18);
  });

  it("only an explicit decision changes the rows: reading the list and the counts writes nothing", async () => {
    const count = async () => (await db().select().from(leadStatusHistory)).length + (await db().select().from(tasks)).length;
    const before = await count();
    await decisions(sc.manager.email, { owner: "all" });
    await decisions(sc.repA.email, {});
    await as(sc.repA.email);
    await getDecisionSummary({ at: NOW });
    await countDecisionReasons({ ...EMPTY_QUERY, noNextStep: true }, { at: NOW });
    expect(await count()).toBe(before);
  });
});

describe("2C: ownership and concurrency (a fresh fixture)", () => {
  let c: DecisionScenario;
  beforeAll(async () => {
    c = await seedDecisionScenario(db(), { key: "8.2-2C" });
  });

  it("transferring one of the 38 from A to B: 19 each, 38 team-wide, and the need to schedule moves with it", async () => {
    await as(c.manager.email);
    await assignRep([c.leads["ATT-A05"]], c.repB.id);
    expect((await decisions(c.repA.email, { reason: "attempted" })).total).toBe(19);
    const b = await decisions(c.repB.email, { reason: "attempted" });
    expect(b.total).toBe(19);
    expect(b.rows.find((r) => r.leadId === c.leads["ATT-A05"])?.reason).toBe("attempted");
    expect((await decisions(c.manager.email, { owner: "all", reason: "attempted", q: c.prefix })).total).toBe(38);
  });

  it("a previously unassigned lead resolved by the manager: its task goes to the person deciding, and it is In follow-up", async () => {
    await as(c.manager.email);
    const target = c.leads.NO1;
    await scheduleDecision(target, { channel: "call", due: JAN2_11AM, requestKey: key(), expectedReason: "no_owner" }, { at: NOW });
    const summary = (await listLeads({ ...EMPTY_QUERY, q: c.names.NO1 }, { now: NOW })).rows[0];
    expect(summary.obligation?.state).toBe("in_follow_up");
    expect((await openTasks(target))[0].ownerId).toBe(c.manager.id);
  });

  it("assigning the other unassigned lead (never attempted) reclassifies it: it leaves the list for Never called, a first call", async () => {
    await as(c.manager.email);
    const target = c.leads.NO2;
    await assignRep([target], c.repA.id);
    const summary = (await listLeads({ ...EMPTY_QUERY, q: c.names.NO2 }, { now: NOW })).rows[0];
    expect(summary.obligation?.state).toBe("never_called");
    expect((await decisions(c.repA.email, {})).rows.some((r) => r.leadId === target)).toBe(false);
    expect(await openTasks(target)).toHaveLength(0);
  });

  it("two people saving the same action: one decision, one task; the other is refused with the current owner and step", async () => {
    const target = c.leads["ATT-B02"];
    await as(c.repB.email);
    await scheduleDecision(target, { channel: "call", due: JAN2_11AM, requestKey: key(), expectedReason: "attempted" }, { at: NOW });
    await as(c.manager.email);
    const second = scheduleDecision(target, { channel: "call", due: "2027-01-03T09:00", requestKey: key(), expectedReason: "attempted" }, { at: NOW });
    await expect(second).rejects.toBeInstanceOf(ConflictError);
    await expect(second).rejects.toThrow(/now has “Follow-up call” due Jan 2, 2027, 11:00 AM ET, owned by Rep B 8\.2-2C \(In follow-up\)/);
    expect(await openTasks(target)).toHaveLength(1);
  });

  it("a double click and a replayed request (the same key): saved once, one task, one timeline row", async () => {
    const target = c.leads["ATT-B03"];
    await as(c.repB.email);
    const requestKey = key();
    const input = { channel: "call", due: JAN2_11AM, requestKey, expectedReason: "attempted" };
    const [one, two] = await Promise.all([scheduleDecision(target, input, { at: NOW }), scheduleDecision(target, input, { at: NOW })]);
    const replay = await scheduleDecision(target, input, { at: NOW });
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(replay.replayed).toBe(true);
    expect(await openTasks(target)).toHaveLength(1);
    const notes = await db().select().from(leadStatusHistory).where(and(eq(leadStatusHistory.leadId, target), eq(leadStatusHistory.requestKey, requestKey)));
    expect(notes).toHaveLength(1);
    // The same for closing: a repeated close with the same key is saved once.
    const closeKey = key();
    const closeTarget = c.leads["ATT-B04"];
    await closeDecision(closeTarget, { status: "not_interested", reason: "Asked us not to follow up", requestKey: closeKey }, { at: NOW });
    const again = await closeDecision(closeTarget, { status: "not_interested", reason: "Asked us not to follow up", requestKey: closeKey }, { at: NOW });
    expect(again.replayed).toBe(true);
    const rows = await db().select().from(leadStatusHistory).where(and(eq(leadStatusHistory.leadId, closeTarget), eq(leadStatusHistory.toStatus, "not_interested"), eq(leadStatusHistory.kind, "status_change")));
    expect(rows).toHaveLength(1);
    // Not interested starts the nurture check-in the outcome rules define (90 days), so it leaves the list.
    const track = await db().select().from(leadTracks).where(and(eq(leadTracks.leadId, closeTarget), eq(leadTracks.status, "active")));
    expect(track).toHaveLength(1);
    expect(track[0].kind).toBe("nurture");
  });

  it("a rep can't decide on another rep's lead; a lead in Trash isn't found", async () => {
    await as(c.repA.email);
    await expect(scheduleDecision(c.leads["ATT-B05"], { channel: "call", due: JAN2_11AM, requestKey: key() }, { at: NOW })).rejects.toThrow();
    await expect(scheduleDecision(c.leads.C09, { channel: "call", due: JAN2_11AM, requestKey: key() }, { at: NOW })).rejects.toThrow();
    expect(await openTasks(c.leads["ATT-B05"])).toHaveLength(0);
  });
});

describe("2D: promises made in a second session win over a stale decision", () => {
  let d: DecisionScenario;
  beforeAll(async () => {
    d = await seedDecisionScenario(db(), { key: "8.2-2D" });
  });

  async function staleSchedule(label: string) {
    await as(d.repA.email);
    return scheduleDecision(d.leads[label], { channel: "call", due: JAN2_11AM, requestKey: key(), expectedReason: "attempted" }, { at: NOW });
  }

  async function noCompetingWork(label: string, openBefore: number) {
    const leadId = d.leads[label];
    expect(await openTasks(leadId)).toHaveLength(openBefore);
    // No provider request: nothing was sent or dialed (the outreach log is empty) and no dialer enrollment.
    expect(await db().select().from(outreachLog)).toHaveLength(0);
    expect(await db().select().from(leadDialerCampaigns).where(eq(leadDialerCampaigns.leadId, leadId))).toHaveLength(0);
  }

  it("an email request: refused, the request stays the only open task", async () => {
    await as(d.repA.email);
    await changeLeadStatus(d.leads["ATT-A06"], "email_requested", "Send the deck");
    const open = (await openTasks(d.leads["ATT-A06"])).length;
    expect(open).toBe(1);
    await expect(staleSchedule("ATT-A06")).rejects.toThrow(/Email due.*nothing was saved/);
    await noCompetingWork("ATT-A06", open);
  });

  it("an agreed callback: refused", async () => {
    await as(d.repA.email);
    await changeLeadStatus(d.leads["ATT-A07"], "callback_requested", null, null, "2027-01-04T10:30");
    const open = (await openTasks(d.leads["ATT-A07"])).length;
    await expect(staleSchedule("ATT-A07")).rejects.toThrow(/Callback/);
    await noCompetingWork("ATT-A07", open);
  });

  it("a meeting: refused", async () => {
    await as(d.repA.email);
    await changeLeadStatus(d.leads["ATT-A08"], "meeting_booked", null, null, "2027-01-06T14:00");
    const open = (await openTasks(d.leads["ATT-A08"])).length;
    await expect(staleSchedule("ATT-A08")).rejects.toThrow(/Meeting/);
    await noCompetingWork("ATT-A08", open);
  });

  it("a contact stop: refused, and a close is refused too", async () => {
    await as(d.repA.email);
    await markLeadDoNotCall(d.leads["ATT-A09"], "Asked not to be called");
    await expect(staleSchedule("ATT-A09")).rejects.toThrow(/do not call/);
    await expect(closeDecision(d.leads["ATT-A09"], { status: "closed_for_now", reason: "stale tab", requestKey: key() }, { at: NOW })).rejects.toThrow(/do not call/);
    await noCompetingWork("ATT-A09", 0);
  });

  it("a reason that changed meanwhile (a Review item opened) is explained, not overwritten", async () => {
    await db().insert(reviewItems).values({ leadId: d.leads["ATT-A10"], reason: "email_bounced" });
    await expect(staleSchedule("ATT-A10")).rejects.toThrow(/The reason changed while the list was open: it was “Previously called · Nothing scheduled” and is now “An open Review item”/);
    await noCompetingWork("ATT-A10", 0);
  });

  it("timeline-only attempts and duplicate JustCall events keep a lead out of Never called and in the list once", async () => {
    const page = await decisions(d.manager.email, { owner: "all", reason: "attempted", q: d.prefix });
    const ids = page.rows.map((r) => r.leadId);
    expect(new Set(ids).size).toBe(ids.length);
    const neverCalled = await orgTotal(d.manager.email, { states: ["never_called"], batch: d.batchId });
    expect(neverCalled).toBe(1); // C01 only
  });
});

describe("2E: the other reasons", () => {
  let e: DecisionScenario;
  beforeAll(async () => {
    e = await seedDecisionScenario(db(), { key: "8.2-2E" });
  });

  it("recovering an overdue step twice gives one task with its original deadline", async () => {
    await as(e.repA.email);
    const target = e.leads.OS1;
    const first = await recoverStep(target, { requestKey: key() }, { at: NOW });
    expect(first.replayed).toBe(false);
    await expect(recoverStep(target, { requestKey: key() }, { at: NOW })).rejects.toBeInstanceOf(ConflictError);
    const open = await openTasks(target);
    expect(open).toHaveLength(1);
    expect(open[0].title).toBe("Day 3 follow-up call");
    // Dec 28, 2026, 12:00 AM ET: the original date, still overdue.
    expect(open[0].dueAt.toISOString()).toBe("2026-12-28T05:00:00.000Z");
    expect(open[0].ownerId).toBe(e.repA.id);
    const summary = (await listLeads({ ...EMPTY_QUERY, q: e.names.OS1 }, { now: NOW })).rows[0];
    expect(summary.obligation?.state).toBe("in_follow_up");
    expect(summary.obligation?.dueAt).toBe("2026-12-28T05:00:00.000Z");
  });

  it("Open review item opens that one item on Review, and only for someone who may see it", async () => {
    await as(e.repA.email);
    const mine = await listReviewItems({ item: e.items.RI1 });
    expect(mine.groups.flatMap((g) => g.items.map((i) => i.id))).toEqual([e.items.RI1]);
    expect(mine.total).toBe(1);
    // Rep A can't open rep B's item this way.
    const theirs = await listReviewItems({ item: e.items.RI2 });
    expect(theirs.groups).toEqual([]);
    expect(theirs.total).toBe(0);
  });

  it("a status change's `before` check runs under the same transaction: when it refuses, nothing changes", async () => {
    await as(e.repA.email);
    const target = e.leads["ATT-A11"];
    await expect(
      changeLeadStatusReporting(target, "closed_for_now", "x", null, null, {
        before: async () => {
          throw new ConflictError("refused");
        },
      }),
    ).rejects.toThrow("refused");
    const [stored] = await db().select({ status: leads.status }).from(leads).where(eq(leads.id, target));
    expect(stored.status).toBe("new");
    expect(await db().select().from(leadStatusHistory).where(and(eq(leadStatusHistory.leadId, target), eq(leadStatusHistory.toStatus, "closed_for_now")))).toHaveLength(0);
  });

  it("an old agreed time: rescheduling doesn't assume the meeting happened", async () => {
    await as(e.repB.email);
    const target = e.leads.SA1;
    await scheduleDecision(target, { channel: "call", due: JAN2_11AM, requestKey: key(), expectedReason: "stale_agreement" }, { at: NOW });
    const detail = await getLead(target);
    expect(detail.status).toBe("new");
    expect(detail.timeline.some((t) => t.kind === "meeting")).toBe(false);
  });

  it("an open Review item links to its item; unassigned work is visible to the manager, not in a rep's list", async () => {
    const manager = await decisions(e.manager.email, { owner: "all", reason: "review_item", q: e.prefix });
    expect(manager.rows.map((r) => r.reviewItem?.reason).sort()).toEqual(["duplicate_phone", "email_bounced"]);
    expect((await decisions(e.manager.email, { owner: "unassigned", q: e.prefix })).total).toBe(2);
    expect((await decisions(e.repA.email, { reason: "no_owner" })).total).toBe(0);
  });

  it("the three nurture records: shown against the policy, the deliberate pause preserved, nothing started on its own", async () => {
    const page = await decisions(e.manager.email, { owner: "all", reason: "nurture", q: e.prefix });
    expect(page.total).toBe(3);
    const nu1 = await db().select().from(leadTracks).where(eq(leadTracks.leadId, e.leads.NU1));
    expect(nu1).toHaveLength(1);
    expect(nu1[0].status).toBe("stopped");
    for (const label of e.groups.nurture) expect(await openTasks(e.leads[label])).toHaveLength(0);
  });

  it("closing a lead that is already Not interested as Not interested logs the outcome again: its nurture check-in starts and it leaves the list", async () => {
    await as(e.repA.email);
    const target = e.leads.NU3;
    const result = await closeDecision(target, { status: "not_interested", reason: "Still no after the board meeting", requestKey: key(), expectedReason: "nurture" }, { at: NOW });
    expect(result.summary).toContain("Next: First check-in after 90 days");
    const active = await db().select().from(leadTracks).where(and(eq(leadTracks.leadId, target), eq(leadTracks.status, "active")));
    expect(active.map((t) => t.kind)).toEqual(["nurture"]);
    expect(await openTasks(target)).toHaveLength(1);
    expect((await decisions(e.manager.email, { owner: "all", reason: "nurture", q: e.prefix })).rows.some((r) => r.leadId === target)).toBe(false);
  });

  it("the counts and reasons after the repairs", async () => {
    await as(e.manager.email);
    const counts = await countDecisionReasons({ ...EMPTY_QUERY, noNextStep: true, batch: e.batchId }, { at: NOW });
    // OS1 recovered, SA1 rescheduled, NU3 closed as Not interested (its check-in started): 49 - 3 = 46.
    expect(counts.byReason).toMatchObject({ attempted: 38, stale_step: 2, stale_agreement: 0, review_item: 2, no_owner: 2, nurture: 2 });
    expect(counts.total).toBe(46);
  });
});

describe("2F: positive control and scale", () => {
  it("46 New rows, 45 in Review and one scheduled: zero first calls; one verified control makes exactly one", async () => {
    const f = await seedFirstCallsScenario(db(), { key: "8.2-2F" });
    await as(f.rep.email);
    expect((await listLeads({ ...EMPTY_QUERY, statuses: ["new"], batch: f.batchId }, { now: NOW })).total).toBe(46);
    expect((await listLeads({ ...EMPTY_QUERY, states: ["review"], batch: f.batchId }, { now: NOW })).total).toBe(45);
    expect((await listLeads({ ...EMPTY_QUERY, states: ["never_called"], batch: f.batchId }, { now: NOW })).total).toBe(0);
    const work = await loadTodayWork(db(), session.user!, { now: NOW });
    expect(work.counts.first_calls).toBe(0);
    await seedFirstCallsScenario(db(), { key: "8.2-2F", control: true });
    expect((await listLeads({ ...EMPTY_QUERY, states: ["never_called"], batch: f.batchId }, { now: NOW })).total).toBe(1);
    expect((await loadTodayWork(db(), session.user!, { now: NOW })).counts.first_calls).toBe(1);
  });

  it("more than one page: resolving the last on a page, then the last in the list, keeps order and counts", async () => {
    const s = await seedDecisionScenario(db(), { key: "8.2-2F-scale", extraAttempted: 40 });
    const user = await as(s.repA.email);
    const query = q({ reason: "attempted", sort: "organization" });
    const page1 = await loadDecisions(db(), user, query, NOW);
    expect(page1.total).toBe(60);
    expect(page1.rows).toHaveLength(DECISION_PAGE_SIZE);
    const last = page1.rows.at(-1)!.leadId;
    expect(page1.nextPageFirstId).not.toBeNull();
    const expectedNext = nextAfter(page1.rows.map((r) => r.leadId), last, new Set([last]), page1.nextPageFirstId);
    expect(expectedNext).toBe(page1.nextPageFirstId);
    await scheduleDecision(last, { channel: "call", due: JAN2_11AM, requestKey: key() }, { at: NOW });
    const again = await loadDecisions(db(), user, query, NOW);
    expect(again.total).toBe(59);
    expect(again.rows.at(-1)!.leadId).toBe(expectedNext);
    const order = await decisionOrder(db(), user, query, NOW);
    const final = order.at(-1)!;
    await closeDecision(final, { status: "closed_for_now", reason: "Duplicate of another record", requestKey: key() }, { at: NOW });
    expect((await loadDecisions(db(), user, query, NOW)).total).toBe(58);
    expect((await decisionOrder(db(), user, query, NOW)).includes(final)).toBe(false);
  });

  it("a genuine zero is a valid answer", async () => {
    const user = await as(sc.repA.email);
    const none = await loadDecisions(db(), user, q({ q: "no such organization anywhere" }), NOW);
    expect(none.total).toBe(0);
    expect(none.rows).toEqual([]);
  });
});

describe("nothing here reaches a provider or changes a lead on its own", () => {
  it("the scenario and the decisions made above left no outreach log and no dialer enrollment", async () => {
    expect(await db().select().from(outreachLog)).toHaveLength(0);
    expect(await db().select().from(leadDialerCampaigns)).toHaveLength(0);
    const unassigned = await db().select().from(leads).where(and(isNull(leads.assignedRepId), eq(leads.id, lead("NO2"))));
    expect(unassigned).toHaveLength(1);
  });
});
