import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EMPTY_QUERY, type LeadQuery } from "@/lib/lead-query";
import { leadAfterRemoval, sequencePlace } from "@/lib/lead-sequence";
import { parseKept } from "@/components/leads/kept-selection";
import { returnFocusToList } from "@/components/workspace/return-focus";
import { NotFoundError } from "@/server/errors";
import { changeLeadStatus, getLead, listLeads } from "@/server/leads";
import {
  RETURN_TO_RESULTS_NEW,
  RETURN_TO_RESULTS_TOTAL,
  cleanScenarioToken,
  ScenarioTokenUsedError,
  seedReturnToResults,
  type ReturnToResultsScenario,
} from "@/server/scenarios/return-to-results";
import { readSeedScenario, runSeedScenario } from "@/server/seed-scenarios";
import type { QuerySelection } from "@/lib/bulk-selection";
import { withoutLeftLeads } from "@/lib/selection-membership";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md section 7, 7A–7C), the service
 * and database side of the return-to-results checks; the browser side is
 * tests/e2e/return-to-results.spec.ts.
 *
 *  - The named seed scenario "return-to-results" gives 62 leads, 46 New, all
 *    rep A's, read back through the lists' own query (`listLeads`) at the
 *    Working rules' fixed clock, January 1, 2027, 11:50 AM ET.
 *  - The orders and pages the walkthrough relies on (New Z to A, row 48 on
 *    page one, row 2 on page two) and who may see them (rep B none, the
 *    manager all of A's through the owner filter).
 *  - 7C: resolving a lead takes it out of the New filter once (46 → 45,
 *    again after a replay), and the shared lead-sequence helper picks the
 *    next row, the row before for a removed last row, and nothing for an
 *    emptied list. That helper is what the slide-over and the decision list
 *    (unit 8.2) both use.
 *  - The focus return after the panel closes (return-focus.ts), on a tiny
 *    stand-in for the page.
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
const NOW = new Date("2027-01-01T16:50:00Z"); // January 1, 2027, 11:50 AM ET
let s: ReturnToResultsScenario;

async function signIn(email: string) {
  session.user = await userByEmail(db(), email);
}

function query(patch: Partial<LeadQuery>): LeadQuery {
  return { ...EMPTY_QUERY, q: s.prefix, ...patch };
}

const zToA = () => ({ sort: "organization" as const, dir: "desc" as const });
const lead = (row: number) => s.leads[row - 1];
const newZtoA = () => s.leads.filter((l) => l.status === "new").reverse().map((l) => l.leadId);

beforeAll(async () => {
  session.db = db();
  s = await seedReturnToResults(db(), { token: "unitfixture" });
});

afterEach(() => {
  session.user = null;
});

describe("the return-to-results scenario", () => {
  it("is 62 fictional organizations, 46 New and 16 Interested, all rep A's, named in a known order", async () => {
    expect(s.leads).toHaveLength(RETURN_TO_RESULTS_TOTAL);
    expect(s.leads.filter((l) => l.status === "new")).toHaveLength(RETURN_TO_RESULTS_NEW);
    expect(s.leads.filter((l) => l.status === "interested")).toHaveLength(16);
    expect(s.leads.map((l) => l.name)).toEqual(s.leads.map((l) => l.name).sort());
    expect(s.prefix).toBe("Rtr unitfixture");
    expect(s.manager.email).toBe("rtr.m.unitfixture@properlypr.com");
  });

  it("takes a new token of 4 to 24 letters only, and the seed route reads a scenario only from a body that names one", async () => {
    expect(cleanScenarioToken("AbCdE")).toBe("abcde");
    expect(cleanScenarioToken("abcd1")).toBeNull(); // not cut down to "abcd": two tokens never become one
    expect(cleanScenarioToken("ab-cd")).toBeNull();
    expect(cleanScenarioToken("abc")).toBeNull();
    expect(cleanScenarioToken("a".repeat(25))).toBeNull();
    expect(cleanScenarioToken(42)).toBeNull();
    await expect(seedReturnToResults(db(), { token: "x" })).rejects.toThrow(/4 to 24 letters/);
    // The same token twice would put two fixtures under one prefix: refused, with nothing written.
    await expect(seedReturnToResults(db(), { token: "UnitFixture" })).rejects.toBeInstanceOf(ScenarioTokenUsedError);
    // Two at once with one new token: one fixture, and the other refused as used.
    const both = await Promise.allSettled([seedReturnToResults(db(), { token: "twinfixture" }), seedReturnToResults(db(), { token: "twinfixture" })]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ScenarioTokenUsedError);
    const again = await runSeedScenario(db(), { scenario: "return-to-results", token: "unitfixture" });
    expect(again.status).toBe(409);
    expect((await runSeedScenario(db(), { scenario: "return-to-results", token: "unit1" })).status).toBe(400);
    expect((await runSeedScenario(db(), { scenario: "nope" })).status).toBe(400);
    session.user = await userByEmail(db(), s.repA.email);
    expect((await listLeads(query({}), { now: NOW })).total).toBe(62);
    session.user = null;
    const post = (body?: string) => new Request("http://localhost/api/test/seed", { method: "POST", body });
    expect(await readSeedScenario(post())).toBeNull();
    expect(await readSeedScenario(post("{}"))).toBeNull();
    expect(await readSeedScenario(post('{"scenario":"return-to-results","token":"abcd"}'))).toEqual({
      scenario: "return-to-results",
      token: "abcd",
    });
    expect(await readSeedScenario(post("not json"))).toEqual({ scenario: "" });
  });
});

describe("7A and 7B: the lists the walkthrough returns to", () => {
  it("rep A: 62 in the scenario, 46 New, Z to A in the order the browser shows", async () => {
    await signIn(s.repA.email);
    expect((await listLeads(query({}), { now: NOW })).total).toBe(62);
    const fresh = await listLeads(query({ statuses: ["new"], ...zToA() }), { now: NOW });
    expect(fresh.total).toBe(46);
    expect(fresh.rows.map((r) => r.id)).toEqual(newZtoA());
    // Interested Leads (the warm list): the 16 Interested.
    const warm = await listLeads(query({ statuses: ["interested"], ...zToA() }), { now: NOW, warm: true });
    expect(warm.total).toBe(16);
    expect(warm.rows.map((r) => r.id)).toEqual(s.leads.filter((l) => l.status === "interested").reverse().map((l) => l.leadId));
  });

  it("row 48 is on page one and row 2 of page two is Org 52, A to Z", async () => {
    await signIn(s.repA.email);
    const one = await listLeads(query({ sort: "organization" }), { now: NOW });
    expect(one.page).toBe(1);
    expect(one.rows).toHaveLength(50);
    expect(one.rows[47].id).toBe(lead(48).leadId);
    const two = await listLeads(query({ sort: "organization", page: 2 }), { now: NOW });
    expect(two.page).toBe(2);
    expect(two.rows.map((r) => r.id)).toEqual(s.leads.slice(50).map((l) => l.leadId));
    expect(two.rows[1].id).toBe(lead(52).leadId);
  });

  it("the manager's owner filter shows all of A's; rep B sees none of them, in the list or by id", async () => {
    await signIn(s.manager.email);
    expect((await listLeads(query({ reps: [s.repA.id], sort: "organization" }), { now: NOW })).total).toBe(62);
    expect((await listLeads(query({ reps: [s.repB.id] }), { now: NOW })).total).toBe(0);
    await signIn(s.repB.email);
    expect((await listLeads(query({}), { now: NOW })).total).toBe(0);
    await expect(getLead(lead(48).leadId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a lead opened from a link, not from the list, has no place in it (no Previous, Next or count)", () => {
    expect(sequencePlace(null, lead(10).leadId)).toBeNull();
    expect(sequencePlace(newZtoA(), lead(4).leadId)).toBeNull(); // Org 04 is Interested, not in the New list
    expect(sequencePlace(newZtoA(), lead(10).leadId)).toMatchObject({ index: 38, total: 46, previous: lead(11).leadId, next: lead(9).leadId });
  });
});

describe("7C: changed membership", () => {
  it("resolving a lead takes it out of the New filter once: 46 → 45, and a replay of the same outcome changes nothing more", async () => {
    await signIn(s.repA.email);
    const before = (await listLeads(query({ statuses: ["new"], ...zToA() }), { now: NOW })).rows.map((r) => r.id);
    expect(before).toHaveLength(46);
    await changeLeadStatus(lead(10).leadId, "no_answer", null, null, null, { requestKey: "c7c1d7a0-8f7e-4a57-9a44-0d8c3f1a0001" });
    const after = await listLeads(query({ statuses: ["new"], ...zToA() }), { now: NOW });
    expect(after.total).toBe(45);
    const afterIds = after.rows.map((r) => r.id);
    expect(afterIds).toEqual(before.filter((id) => id !== lead(10).leadId));
    // The slide-over (and then the focus) moves to the next row still there: Org 09, Z to A.
    expect(leadAfterRemoval(before, afterIds, lead(10).leadId)).toBe(lead(9).leadId);

    // The same click again (a double-click, a retry) is saved once: still 45.
    await changeLeadStatus(lead(10).leadId, "no_answer", null, null, null, { requestKey: "c7c1d7a0-8f7e-4a57-9a44-0d8c3f1a0001" });
    expect((await listLeads(query({ statuses: ["new"] }), { now: NOW })).total).toBe(45);
    // The whole scenario still has 62; the lead is still A's, only out of New.
    expect((await listLeads(query({}), { now: NOW })).total).toBe(62);
  });

  it("a removed last row moves to the row before it; an emptied list leaves nothing to move to", async () => {
    await signIn(s.repA.email);
    const before = (await listLeads(query({ statuses: ["new"], ...zToA() }), { now: NOW })).rows.map((r) => r.id);
    expect(before[before.length - 1]).toBe(lead(1).leadId);
    await changeLeadStatus(lead(1).leadId, "no_answer");
    const after = (await listLeads(query({ statuses: ["new"], ...zToA() }), { now: NOW })).rows.map((r) => r.id);
    expect(after).toHaveLength(before.length - 1);
    expect(leadAfterRemoval(before, after, lead(1).leadId)).toBe(lead(2).leadId);

    const only = await listLeads(query({ q: lead(5).name, statuses: ["new"] }), { now: NOW });
    expect(only.rows.map((r) => r.id)).toEqual([lead(5).leadId]);
    await changeLeadStatus(lead(5).leadId, "no_answer");
    const empty = await listLeads(query({ q: lead(5).name, statuses: ["new"] }), { now: NOW });
    expect(empty.total).toBe(0);
    expect(leadAfterRemoval([lead(5).leadId], [], lead(5).leadId)).toBeNull();
  });
});

describe("7C: a selection made across pages drops a lead that left the list (selection-membership.ts)", () => {
  const selection: QuerySelection = {
    key: "q=x&status=new",
    mode: "all",
    requested: 4,
    leadIds: ["l1", "l2", "l3", "l4"],
    organizationIds: ["o1", "o2", "o3", "o4"],
    organizationCount: 4,
    firstNames: ["Org 1", "Org 2", "Org 3"],
    matching: 4,
  };

  it("takes the lead, its organization and its name out, and counts one fewer matching", () => {
    expect(withoutLeftLeads(selection, new Map([["l2", "Org 2"]]))).toEqual({
      ...selection,
      leadIds: ["l1", "l3", "l4"],
      organizationIds: ["o1", "o3", "o4"],
      organizationCount: 3,
      firstNames: ["Org 1", "Org 3"],
      matching: 3,
    });
  });

  it("leaves a selection without those leads as it was, and clears one with nothing left", () => {
    expect(withoutLeftLeads(selection, new Map([["other", "Org 9"]]))).toBe(selection);
    expect(withoutLeftLeads(selection, new Map(selection.leadIds.map((id, i) => [id, `Org ${i + 1}`])))).toBeNull();
  });
});

describe("7B: the selection kept for the tab (kept-selection.ts)", () => {
  it("reads back what it keeps, and nothing from anything malformed", () => {
    const query = {
      key: "q=x",
      mode: "all",
      requested: 2,
      leadIds: ["l1", "l2"],
      organizationIds: ["o1", "o2"],
      organizationCount: 2,
      firstNames: ["Org 1", "Org 2"],
      matching: 2,
    };
    expect(parseKept(JSON.stringify({ key: "q=x", ids: ["l1"], query }))).toEqual({ key: "q=x", ids: ["l1"], query });
    expect(parseKept(JSON.stringify({ key: "q=x", ids: ["l1"], query: null }))).toEqual({ key: "q=x", ids: ["l1"], query: null });
    // A broken selection across pages is dropped, the ticks kept.
    expect(parseKept(JSON.stringify({ key: "q=x", ids: [], query: { ...query, organizationIds: ["o1"] } }))).toEqual({ key: "q=x", ids: [], query: null });
    expect(parseKept(JSON.stringify({ key: "q=x", ids: [], query: { ...query, mode: "some" } }))?.query).toBeNull();
    for (const raw of [null, "", "not json", "[]", "42", '{"ids":["l1"]}', '{"key":"q=x","ids":[1]}']) expect(parseKept(raw)).toBeNull();
  });
});

describe("the focus after the panel closes (return-focus.ts)", () => {
  // A stand-in for the page: rows by lead id, each with an open button; and maybe an empty state.
  function page(rows: string[], { empty = false } = {}) {
    const focused: string[] = [];
    const scrolled: string[] = [];
    const button = (id: string) => ({
      closest: () => ({ scrollIntoView: () => scrolled.push(id) }),
      focus: () => focused.push(id),
    });
    const emptyState = { focus: () => focused.push("empty") };
    vi.stubGlobal("CSS", { escape: (v: string) => v });
    vi.stubGlobal("document", {
      querySelector: (selector: string) => {
        if (selector === "[data-lead-list-empty]") return empty ? emptyState : null;
        const id = selector.match(/^\[data-lead-row="(.+)"\] \[data-lead-open\]$/)?.[1];
        return id && rows.includes(id) ? button(id) : null;
      },
    });
    return { focused, scrolled };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("goes to the row of the lead the panel showed last, and keeps it in view", () => {
    const p = page(["a", "b", "c"]);
    expect(returnFocusToList("b", ["a", "b", "c"])).toBe("row");
    expect(p.focused).toEqual(["b"]);
    expect(p.scrolled).toEqual(["b"]);
  });

  it("goes to the next row still there when the lead left the list, else the one before, else the empty state", () => {
    let p = page(["a", "c"]);
    expect(returnFocusToList("b", ["a", "b", "c"])).toBe("neighbour");
    expect(p.focused).toEqual(["c"]);
    p = page(["a", "b"]);
    expect(returnFocusToList("c", ["a", "b", "c"])).toBe("neighbour");
    expect(p.focused).toEqual(["b"]);
    p = page([], { empty: true });
    expect(returnFocusToList("a", ["a"])).toBe("empty");
    expect(p.focused).toEqual(["empty"]);
  });

  it("leaves the focus alone for a lead that was never in the list (opened from search, the bell or a link)", () => {
    const p = page(["a", "c"], { empty: true });
    expect(returnFocusToList("z", ["a", "c"])).toBeNull();
    expect(returnFocusToList("z", null)).toBeNull();
    expect(p.focused).toEqual([]);
  });
});
