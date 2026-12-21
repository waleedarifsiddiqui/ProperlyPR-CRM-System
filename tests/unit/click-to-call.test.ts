import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { startJustCallCallAction } from "@/app/actions/click-to-call";
import { callStartedNote, isHandheld, justCallDialTargets } from "@/lib/click-to-call";
import type { LeadStatus } from "@/lib/status-values";
import { DoNotCallError, InvalidInputError, NotFoundError, OutreachPausedError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { dialBases, startJustCallCall } from "@/server/click-to-call";
import { assertOutreachAllowed } from "@/server/outreach";
import { getLead, markLeadDoNotCall } from "@/server/leads";
import { clearDoNotCall } from "@/server/do-not-call";
import { resolveReviewItem } from "@/server/review";
import { updateOrganizationDetails } from "@/server/organizations";
import { toEnvelope } from "@/server/events-postgres";
import { rehydrateEvent } from "@/server/live-transport";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Unit 2.6: click-to-call through JustCall, through the real server function
 * against a seeded in-memory database (requireUser() mocked as in
 * justcall-export.test.ts).
 *
 * The heart of it is done rules 2 and 5 ("dnc should also block calls and
 * export to justcall"): a do-not-call lead and a paused lead are refused on
 * the server, whether "Call" is pressed or the action is called directly, and
 * no link to JustCall is handed out for them. JustCall is never contacted by
 * the server (it opens JustCall in the browser), so `fetch` must never run.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);
/** Records the reader the outreach guard got: inside a transaction (under the lock), not the plain database. */
const guard = vi.hoisted(() => ({ readers: [] as unknown[] }));

vi.mock("@/server/auth", () => ({
  requireUser: vi.fn(async () => {
    if (!session.user) {
      // The real requireUser() redirects; so does this, with Next's own redirect error.
      const { redirect } = await import("next/navigation");
      redirect("/sign-in");
    }
    return session.user!;
  }),
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));
vi.mock("@/server/outreach", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/outreach")>();
  return {
    ...real,
    assertOutreachAllowed: vi.fn(async (...args: Parameters<typeof real.assertOutreachAllowed>) => {
      guard.readers.push(args[0]);
      return real.assertOutreachAllowed(...args);
    }),
  };
});

const db = setupTestDb();

let admin: Awaited<ReturnType<typeof userByEmail>>;
let sehar: Awaited<ReturnType<typeof userByEmail>>;
let eman: Awaited<ReturnType<typeof userByEmail>>;
let n = 0;
const noFetch = vi.fn(async () => {
  throw new Error("click-to-call must not make any HTTP request");
});

function tag(label = "Clickcall"): string {
  n++;
  return `${label} ${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}x`;
}

/** A number no seeded lead has. */
function phone(): string {
  n++;
  return `732556${String(3000 + n).padStart(4, "0")}`;
}

async function makeLead(values: { repId?: string | null; status?: LeadStatus; doNotCall?: boolean; phone?: string | null } = {}) {
  const name = tag();
  const [org] = await db()
    .insert(organizations)
    .values({ name, assignedRepId: values.repId ?? null })
    .returning();
  const status = values.status ?? "interested";
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: "Pat Doe",
      phone: values.phone === undefined ? phone() : values.phone,
      status,
      doNotCall: values.doNotCall ?? status === "do_not_call",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead, name };
}

async function pause(lead: { id: string; organizationId: string }) {
  const [item] = await db()
    .insert(reviewItems)
    .values({ leadId: lead.id, organizationId: lead.organizationId, reason: "dnc_phone", details: {} })
    .returning();
  return item;
}

async function leadRow(id: string) {
  const [row] = await db().select().from(leads).where(eq(leads.id, id));
  return row;
}

async function callRows(leadId: string) {
  return db()
    .select()
    .from(leadStatusHistory)
    .where(eq(leadStatusHistory.leadId, leadId))
    .orderBy(desc(leadStatusHistory.createdAt))
    .then((rows) => rows.filter((r) => r.kind === "justcall_call"));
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

/** Calls `work`, expects it to be refused with `type`, and checks nothing was written, published or opened. */
async function expectRefused(leadId: string, work: () => Promise<unknown>, type: new (...args: never[]) => Error) {
  const before = await leadRow(leadId);
  const { result, events } = await capture(() => work().then(
    (value) => ({ value, error: null as unknown }),
    (error: unknown) => ({ value: null, error }),
  ));
  expect(result.error).toBeInstanceOf(type);
  expect(result.value).toBeNull();
  expect(events).toHaveLength(0);
  if (before) {
    expect(await callRows(leadId)).toHaveLength(0);
    expect((await leadRow(leadId)).version).toBe(before.version);
  }
  expect(noFetch).not.toHaveBeenCalled();
  return result.error as Error;
}

beforeAll(async () => {
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

beforeEach(() => {
  session.user = admin;
  guard.readers.length = 0;
  noFetch.mockClear();
  vi.stubGlobal("fetch", noFetch);
  // As in production: no test-only override of JustCall's addresses.
  vi.stubEnv("E2E_TEST_ROUTES", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// --- Done rules 2 and 5: refused on the server ----------------------------------------

describe("do-not-call and paused leads are refused on the server (done rules 2 and 5)", () => {
  it("refuses a do-not-call lead: DoNotCallError, no JustCall link, nothing written or published", async () => {
    const { lead } = await makeLead({ status: "do_not_call", repId: sehar.id });
    session.user = sehar;
    const error = await expectRefused(lead.id, () => startJustCallCall(lead.id), DoNotCallError);
    expect(error).not.toBeInstanceOf(OutreachPausedError);
    expect(error.message).toBe("This lead is do-not-call. The CRM won't call, text, email or export it.");
  });

  it("refuses a do-not-call lead when the Server Action is called directly (no screen involved)", async () => {
    const { lead } = await makeLead({ status: "do_not_call", repId: sehar.id });
    session.user = sehar;
    const { result, events } = await capture(() => startJustCallCallAction(lead.id));
    expect(result).toEqual({ ok: false, error: "This lead is do-not-call. The CRM won't call, text, email or export it." });
    expect(JSON.stringify(result)).not.toMatch(/justcall\.io|justcall:\/\/|\+1/);
    expect(events).toHaveLength(0);
    expect(await callRows(lead.id)).toHaveLength(0);
  });

  it("refuses a lead whose flag stuck after its status moved on (the flag, not the status, decides)", async () => {
    const { lead } = await makeLead({ status: "interested", doNotCall: true });
    await expectRefused(lead.id, () => startJustCallCall(lead.id), DoNotCallError);
  });

  it("refuses a lead paused by an open dnc_phone Review item, directly too, and allows it once the item is resolved", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    const item = await pause(lead);
    session.user = sehar;
    const error = await expectRefused(lead.id, () => startJustCallCall(lead.id), OutreachPausedError);
    expect(error.message).toContain("Outreach to this lead is paused");
    const direct = await startJustCallCallAction(lead.id);
    expect(direct).toEqual({ ok: false, error: error.message });
    expect(await callRows(lead.id)).toHaveLength(0);

    await db().update(reviewItems).set({ resolvedAt: new Date(), resolvedById: admin.id }).where(eq(reviewItems.id, item.id));
    const allowed = await startJustCallCall(lead.id);
    expect(allowed.webDialerUrl).toBe(`https://app.justcall.io/dialer?numbers=+1${lead.phone}`);
    expect(await callRows(lead.id)).toHaveLength(1);
  });

  it("refuses an admin too: nobody calls a do-not-call or paused lead", async () => {
    const dnc = await makeLead({ status: "do_not_call", repId: eman.id });
    const paused = await makeLead({ repId: eman.id });
    await pause(paused.lead);
    session.user = admin;
    await expectRefused(dnc.lead.id, () => startJustCallCall(dnc.lead.id), DoNotCallError);
    await expectRefused(paused.lead.id, () => startJustCallCall(paused.lead.id), OutreachPausedError);
  });

  it("a lead marked do not call after a call was started is refused the next time", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    session.user = sehar;
    await startJustCallCall(lead.id);
    await markLeadDoNotCall(lead.id, "Asked us to stop calling");
    await expect(startJustCallCall(lead.id)).rejects.toBeInstanceOf(DoNotCallError);
    expect(await callRows(lead.id)).toHaveLength(1);
  });

  it("unit 2.4b: once another lead with the same phone is marked do not call, the lead is refused until its Review item is resolved", async () => {
    const number = phone();
    const marked = await makeLead({ repId: sehar.id, phone: number });
    const sharer = await makeLead({ repId: eman.id, phone: number });
    // Before the mark nothing stands in its way.
    await expect(db().transaction((tx) => assertOutreachAllowed(tx, sharer.lead.id))).resolves.toBeUndefined();

    session.user = sehar;
    await markLeadDoNotCall(marked.lead.id, "Asked us never to call this number");

    // Refused for its rep and for an admin, through the function and the Server Action.
    session.user = eman;
    const error = await expectRefused(sharer.lead.id, () => startJustCallCall(sharer.lead.id), OutreachPausedError);
    expect(error.message).toContain("Outreach to this lead is paused");
    const direct = await startJustCallCallAction(sharer.lead.id);
    expect(direct).toEqual({ ok: false, error: error.message });
    expect(JSON.stringify(direct)).not.toMatch(/justcall\.io|justcall:\/\/|\+1/);
    session.user = admin;
    await expectRefused(sharer.lead.id, () => startJustCallCall(sharer.lead.id), OutreachPausedError);
    await expectRefused(marked.lead.id, () => startJustCallCall(marked.lead.id), DoNotCallError);
    expect(await callRows(sharer.lead.id)).toHaveLength(0);

    // Clearing the marked lead's flag doesn't lift the pause; resolving the item does.
    await clearDoNotCall(marked.lead.id, "Marked on the wrong record");
    await expectRefused(sharer.lead.id, () => startJustCallCall(sharer.lead.id), OutreachPausedError);
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.leadId, sharer.lead.id));
    await resolveReviewItem(item.id);
    expect((await startJustCallCall(sharer.lead.id)).webDialerUrl).toBe(`https://app.justcall.io/dialer?numbers=+1${number}`);
  });

  it("unit 2.4d: once a do-not-call lead is given the same phone, the lead is refused until its Review item is resolved", async () => {
    const number = phone();
    const dnc = await makeLead({ repId: sehar.id, status: "do_not_call", phone: null });
    const sharer = await makeLead({ repId: eman.id, phone: number });
    await expect(db().transaction((tx) => assertOutreachAllowed(tx, sharer.lead.id))).resolves.toBeUndefined();

    // Sehar gives her do-not-call lead that number on the record.
    session.user = sehar;
    await updateOrganizationDetails(dnc.org.id, { phone: number });

    // Refused for its rep and for an admin, through the function and the Server Action.
    session.user = eman;
    const error = await expectRefused(sharer.lead.id, () => startJustCallCall(sharer.lead.id), OutreachPausedError);
    expect(error.message).toContain("Outreach to this lead is paused");
    const direct = await startJustCallCallAction(sharer.lead.id);
    expect(direct).toEqual({ ok: false, error: error.message });
    expect(JSON.stringify(direct)).not.toMatch(/justcall\.io|justcall:\/\/|\+1/);
    session.user = admin;
    await expectRefused(sharer.lead.id, () => startJustCallCall(sharer.lead.id), OutreachPausedError);
    await expectRefused(dnc.lead.id, () => startJustCallCall(dnc.lead.id), DoNotCallError);
    expect(await callRows(sharer.lead.id)).toHaveLength(0);

    // Resolving the item lifts it.
    const [item] = await db().select().from(reviewItems).where(eq(reviewItems.leadId, sharer.lead.id));
    expect(item.details).toMatchObject({ cause: "phone_change", markedLeadId: dnc.lead.id });
    await resolveReviewItem(item.id);
    expect((await startJustCallCall(sharer.lead.id)).webDialerUrl).toBe(`https://app.justcall.io/dialer?numbers=+1${number}`);
  });

  it("runs the guard inside the transaction that locks the lead, before anything is written", async () => {
    const { lead } = await makeLead();
    await startJustCallCall(lead.id);
    expect(guard.readers).toHaveLength(1);
    // A transaction handle, not the plain database: the check holds the lead's lock until the commit.
    expect(guard.readers[0]).not.toBe(session.db);
    expect(guard.readers[0]).toHaveProperty("rollback");
  });
});

// --- Who may call ---------------------------------------------------------------------

describe("who may call", () => {
  it("a rep calls their own and unassigned leads; calling the unassigned one claims it for them (unit 2.11)", async () => {
    const own = await makeLead({ repId: sehar.id });
    const unassigned = await makeLead();
    session.user = sehar;
    expect((await startJustCallCall(own.lead.id)).leadId).toBe(own.lead.id);
    expect(await leadRow(own.lead.id)).toMatchObject({ assignedRepId: sehar.id });
    expect((await startJustCallCall(unassigned.lead.id)).leadId).toBe(unassigned.lead.id);
    expect(await leadRow(unassigned.lead.id)).toMatchObject({ assignedRepId: sehar.id });
  });

  it("another rep's lead is not found for a rep (no name, no link), and nothing is written", async () => {
    const other = await makeLead({ repId: eman.id });
    session.user = sehar;
    const error = await expectRefused(other.lead.id, () => startJustCallCall(other.lead.id), NotFoundError);
    expect(error.message).toBe("That lead no longer exists or isn't yours to see.");
    expect(await startJustCallCallAction(other.lead.id)).toEqual({ ok: false, error: error.message });
  });

  it("an admin calls any rep's lead", async () => {
    const other = await makeLead({ repId: eman.id });
    expect((await startJustCallCall(other.lead.id)).leadId).toBe(other.lead.id);
  });

  it("leads in Trash (lead or organization) and unknown or malformed ids are not found", async () => {
    const trashed = await makeLead();
    await db().update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, trashed.lead.id));
    const orgTrashed = await makeLead();
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, orgTrashed.org.id));
    await expectRefused(trashed.lead.id, () => startJustCallCall(trashed.lead.id), NotFoundError);
    await expectRefused(orgTrashed.lead.id, () => startJustCallCall(orgTrashed.lead.id), NotFoundError);
    await expect(startJustCallCall("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
    await expect(startJustCallCall("not-a-uuid")).rejects.toBeInstanceOf(NotFoundError);
    await expect(startJustCallCall(42 as unknown as string)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a lead with no phone is refused with a clear message", async () => {
    const { lead } = await makeLead({ phone: null });
    const error = await expectRefused(lead.id, () => startJustCallCall(lead.id), InvalidInputError);
    expect(error.message).toBe("This lead has no phone number to call. Add one on the record first.");
  });

  it("signed-out and pending people are sent to sign in (requireUser) before anything happens", async () => {
    const { lead } = await makeLead();
    session.user = null;
    await expect(startJustCallCall(lead.id)).rejects.toThrow(/NEXT_REDIRECT/);
    // The action lets the redirect through rather than turning it into a message.
    await expect(startJustCallCallAction(lead.id)).rejects.toThrow(/NEXT_REDIRECT/);
    expect(await callRows(lead.id)).toHaveLength(0);
    expect(guard.readers).toHaveLength(0);
  });
});

// --- What a call does ------------------------------------------------------------------

describe("starting a call", () => {
  it("returns JustCall's links, writes 'Call started by …' on the timeline and publishes the change; status and rep unchanged", async () => {
    const { lead, name } = await makeLead({ repId: sehar.id, status: "voicemail" });
    session.user = sehar;
    const { result, events } = await capture(() => startJustCallCall(lead.id));
    const display = `(${lead.phone!.slice(0, 3)}) ${lead.phone!.slice(3, 6)}-${lead.phone!.slice(6)}`;
    expect(result).toMatchObject({
      leadId: lead.id,
      organizationName: name,
      number: `+1${lead.phone}`,
      phoneDisplay: display,
      webDialerUrl: `https://app.justcall.io/dialer?numbers=+1${lead.phone}`,
      appUrl: `justcall://app/call?number=+1${lead.phone}`,
    });
    expect(noFetch).not.toHaveBeenCalled();

    const row = await leadRow(lead.id);
    expect(row).toMatchObject({ status: "voicemail", doNotCall: false, assignedRepId: sehar.id, version: lead.version + 1 });
    const [entry] = await callRows(lead.id);
    expect(entry).toMatchObject({
      kind: "justcall_call",
      changedById: sehar.id,
      fromStatus: "voicemail",
      toStatus: "voicemail",
      source: "manual",
      note: `To ${display}.`,
      marksDoNotCall: false,
    });
    expect(entry.note).toBe(callStartedNote(display));

    // Published: open timelines show it; another rep isn't told; another instance rebuilds it.
    expect(events).toHaveLength(1);
    expect(eventForViewer(events[0], sehar)).toMatchObject({
      type: "lead.changed",
      lead: { id: lead.id, version: lead.version + 1 },
      change: { kind: "justcall_call", actorName: "Sehar", note: `To ${display}.` },
    });
    expect(eventForViewer(events[0], eman)).toBeNull();
    expect(await rehydrateEvent(db(), toEnvelope(events[0], "another-instance"))).toEqual(events[0]);
    expect(result.lead).toMatchObject({ id: lead.id, version: lead.version + 1 });

    // The record's timeline has it.
    const detail = await getLead(lead.id);
    expect(detail.timeline[0]).toMatchObject({ kind: "justcall_call", actorName: "Sehar", note: `To ${display}.` });
  });

  it("each tap writes its own row (two calls, two entries)", async () => {
    const { lead } = await makeLead();
    await startJustCallCall(lead.id);
    await startJustCallCall(lead.id);
    expect(await callRows(lead.id)).toHaveLength(2);
  });

  it("the Server Action returns the same links on success", async () => {
    const { lead } = await makeLead();
    const result = await startJustCallCallAction(lead.id);
    expect(result).toMatchObject({
      ok: true,
      data: { leadId: lead.id, webDialerUrl: `https://app.justcall.io/dialer?numbers=+1${lead.phone}` },
    });
  });

  it("uses the test-only addresses only where the test routes are on", async () => {
    vi.stubEnv("JUSTCALL_DIALER_URL", "http://localhost:3100/api/test/justcall/dialer");
    vi.stubEnv("JUSTCALL_APP_CALL_URL", "http://localhost:3100/api/test/justcall/app/call");
    const { lead } = await makeLead();
    expect((await startJustCallCall(lead.id)).webDialerUrl).toBe(`https://app.justcall.io/dialer?numbers=+1${lead.phone}`);
    vi.stubEnv("E2E_TEST_ROUTES", "1");
    expect(await startJustCallCall(lead.id)).toMatchObject({
      webDialerUrl: `http://localhost:3100/api/test/justcall/dialer?numbers=+1${lead.phone}`,
      appUrl: `http://localhost:3100/api/test/justcall/app/call?number=+1${lead.phone}`,
    });
    expect(dialBases({ E2E_TEST_ROUTES: "1", NODE_ENV: "production", JUSTCALL_DIALER_URL: "http://evil.test" })).toEqual({});
    expect(dialBases({ JUSTCALL_DIALER_URL: "http://evil.test" })).toEqual({});
  });
});

// --- The links and the device ------------------------------------------------------------

describe("JustCall's links", () => {
  it("builds the documented web dialer URL and the app link with a +1 number", () => {
    expect(justCallDialTargets("6095200900")).toEqual({
      number: "+16095200900",
      webDialerUrl: "https://app.justcall.io/dialer?numbers=+16095200900",
      appUrl: "justcall://app/call?number=+16095200900",
    });
    expect(justCallDialTargets("6095200900", { webDialerUrl: "http://x.test/d?a=1" }).webDialerUrl).toBe(
      "http://x.test/d?a=1&numbers=+16095200900",
    );
    expect(() => justCallDialTargets("609520090")).toThrow();
    expect(() => justCallDialTargets("+16095200900")).toThrow();
  });

  it("opens the app on phones and tablets, the web dialer on computers", () => {
    const pixel7 =
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
    const ipadDesktopMode = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
    const windowsChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    expect(isHandheld({ userAgent: pixel7 })).toBe(true);
    expect(isHandheld({ userAgent: iphone })).toBe(true);
    expect(isHandheld({ userAgent: ipadDesktopMode, maxTouchPoints: 5 })).toBe(true);
    expect(isHandheld({ userAgent: ipadDesktopMode, maxTouchPoints: 0 })).toBe(false);
    expect(isHandheld({ userAgent: windowsChrome })).toBe(false);
    expect(isHandheld({ userAgent: windowsChrome, userAgentData: { mobile: true } })).toBe(true);
  });
});

// --- No tel: links left, nothing dialled from the server -----------------------------------

describe("the screens", () => {
  const root = join(__dirname, "..", "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");

  it.each([
    "src/components/organizations/organization-record.tsx",
    "src/components/leads/lead-slide-over.tsx",
    "src/components/today/today-view.tsx",
    "src/components/leads/click-to-call.tsx",
  ])("%s has no tel: link and uses the Call button", (file) => {
    const source = read(file);
    expect(source).not.toMatch(/["'`]tel:/);
    expect(source).not.toMatch(/["'`]sms:/);
    if (!file.endsWith("click-to-call.tsx")) expect(source).toMatch(/<CallButton\b/);
  });

  it("the server side makes no HTTP request and builds no link itself before the guard", () => {
    const server = read("src/server/click-to-call.ts");
    expect(server).not.toMatch(/\bfetch\(|justCallClientFromEnv|api\.justcall/);
    // The links are built only in the return, after the transaction (and its guard) has committed.
    const guardAt = server.indexOf("await assertOutreachAllowed(tx, leadId)");
    const linksAt = server.indexOf("justCallDialTargets(phone");
    expect(guardAt).toBeGreaterThan(0);
    expect(linksAt).toBeGreaterThan(guardAt);
    // The browser never builds the links: the component only uses what the action returns.
    expect(read("src/components/leads/click-to-call.tsx")).not.toMatch(/justCallDialTargets|app\.justcall\.io|justcall:\/\//);
  });
});
