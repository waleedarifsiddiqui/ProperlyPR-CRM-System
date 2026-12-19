import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/db/client";
import type { ChangeEntry, LeadSummary } from "@/lib/lead-types";
import {
  InProcessTransport,
  publishUsersChanged,
  setEventTransport,
  subscribeToEvents,
  type LeadChangeEvent,
  type LeadsImportedEvent,
  type UsersChangedEvent,
  type WorkspaceEvent,
} from "@/server/events";
import {
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeTooLargeError,
  LIVE_CHANNEL,
  NOTIFY_PAYLOAD_LIMIT,
  PostgresTransport,
  toEnvelope,
  type Envelope,
  type PostgresTransportOptions,
} from "@/server/events-postgres";
import {
  chooseLiveTransport,
  closeOnShutdown,
  installedLiveTransport,
  installLiveTransport,
  resetInstalledLiveTransport,
  type ShutdownProcess,
} from "@/server/live-transport";
import { FakePostgres, tick } from "../helpers/fake-pg";

/**
 * Unit 1.10: the Postgres LISTEN/NOTIFY transport for live updates, against a
 * fake of the pg client (no real Postgres in the test run), and the start-up
 * rule that picks it. The re-read from the database is covered against PGlite
 * in live-rehydrate.test.ts.
 */

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const CHANGE_ID = "22222222-2222-4222-8222-222222222222";
const REP_ID = "33333333-3333-4333-8333-333333333333";
const BATCH_ID = "44444444-4444-4444-8444-444444444444";

function leadChanged(overrides: Partial<LeadChangeEvent> = {}, note: string | null = "Call back Tuesday."): LeadChangeEvent {
  const lead = {
    id: LEAD_ID,
    organizationId: "55555555-5555-4555-8555-555555555555",
    organizationName: "Hoboken Community Garden",
    assignedRepId: REP_ID,
    status: "interested",
    version: 4,
  } as LeadSummary;
  const change: ChangeEntry = {
    id: CHANGE_ID,
    leadId: LEAD_ID,
    organizationName: lead.organizationName,
    kind: "status_change",
    fromStatus: "new",
    toStatus: "interested",
    note,
    actorName: "Sehar",
    at: "2026-12-19T15:00:00.000Z",
  };
  return { type: "lead.changed", id: crypto.randomUUID(), lead, change, previousAssignedRepId: null, ...overrides };
}

function usersChanged(): UsersChangedEvent {
  return { type: "users.changed", id: crypto.randomUUID(), pendingCount: 2, subjectId: REP_ID };
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const silent = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("the NOTIFY envelope", () => {
  it("carries ids only for a lead change, however long the note and names are, and reads back the same", () => {
    const longNote = 'é"\\\n\u0001'.repeat(400); // 2,000 characters that JSON-escape badly
    const event = leadChanged({ previousAssignedRepId: REP_ID, trashed: true }, longNote);
    event.lead.organizationName = "Ω".repeat(5_000);
    const envelope = toEnvelope(event, "instance-a");
    expect(envelope).toEqual({
      v: 1,
      type: "lead.changed",
      id: event.id,
      origin: "instance-a",
      leadId: LEAD_ID,
      changeId: CHANGE_ID,
      previousAssignedRepId: REP_ID,
      trashed: true,
    });
    const payload = encodeEnvelope(envelope);
    expect(bytes(payload)).toBeLessThan(400);
    expect(payload).not.toContain("Ω");
    expect(decodeEnvelope(payload)).toEqual(envelope);
    // Not trashed: no flag at all.
    expect(toEnvelope(leadChanged(), "a")).not.toHaveProperty("trashed");
  });

  it("sends an import's batch id, never its list of reassigned leads", () => {
    const reassigned = Array.from({ length: 5_000 }, () => ({
      leadId: crypto.randomUUID(),
      assignedRepId: REP_ID,
      previousAssignedRepId: null,
    }));
    const event: LeadsImportedEvent = { type: "leads.imported", id: crypto.randomUUID(), batchId: BATCH_ID, reassigned };
    const envelope = toEnvelope(event, "a");
    expect(envelope).toEqual({ v: 1, type: "leads.imported", id: event.id, origin: "a", batchId: BATCH_ID });
    const payload = encodeEnvelope(envelope);
    expect(bytes(payload)).toBeLessThan(200);
    expect(decodeEnvelope(payload)).toEqual(envelope);
  });

  it("sends a users change as it is", () => {
    const event = usersChanged();
    const envelope = toEnvelope(event, "a") as Extract<Envelope, { type: "users.changed" }>;
    expect(envelope).toEqual({ v: 1, type: "users.changed", id: event.id, origin: "a", pendingCount: 2, subjectId: REP_ID });
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual(envelope);
    expect(decodeEnvelope(encodeEnvelope({ ...envelope, subjectId: null, pendingCount: 0 }))).toMatchObject({ subjectId: null, pendingCount: 0 });
  });

  it("refuses an envelope Postgres would refuse (8000 bytes or more), counting bytes, not characters", () => {
    const base: Envelope = { v: 1, type: "users.changed", id: "", origin: "a", pendingCount: 0, subjectId: null };
    const overhead = bytes(JSON.stringify(base));
    const fits = { ...base, id: "x".repeat(NOTIFY_PAYLOAD_LIMIT - 1 - overhead) };
    expect(bytes(encodeEnvelope(fits))).toBe(NOTIFY_PAYLOAD_LIMIT - 1);
    const tooBig = { ...base, id: "x".repeat(NOTIFY_PAYLOAD_LIMIT - overhead) };
    expect(() => encodeEnvelope(tooBig)).toThrow(EnvelopeTooLargeError);
    // 4,000 two-byte characters are 8,000 bytes.
    expect(() => encodeEnvelope({ ...base, id: "é".repeat(4_000) })).toThrow(EnvelopeTooLargeError);
  });

  it("ignores anything that isn't a valid envelope", () => {
    const good = encodeEnvelope(toEnvelope(leadChanged(), "a"));
    const parsed = JSON.parse(good) as Record<string, unknown>;
    const variant = (patch: Record<string, unknown>) => JSON.stringify({ ...parsed, ...patch });
    for (const payload of [
      undefined,
      "",
      "not json",
      "[]",
      "null",
      "42",
      variant({ v: 2 }),
      variant({ type: "lead.deleted" }),
      variant({ leadId: "not-a-uuid" }),
      variant({ changeId: undefined }),
      variant({ previousAssignedRepId: 7 }),
      variant({ trashed: false }),
      variant({ id: "" }),
      variant({ id: "x".repeat(201) }),
      variant({ origin: 5 }),
      JSON.stringify({ v: 1, type: "users.changed", id: "e", origin: "a", pendingCount: -1, subjectId: null }),
      JSON.stringify({ v: 1, type: "users.changed", id: "e", origin: "a", pendingCount: 1.5, subjectId: null }),
      JSON.stringify({ v: 1, type: "users.changed", id: "e", origin: "a", pendingCount: 1, subjectId: "bob" }),
      JSON.stringify({ v: 1, type: "leads.imported", id: "e", origin: "a", batchId: "batch-1" }),
    ]) {
      expect(decodeEnvelope(payload), String(payload)).toBeNull();
    }
    expect(decodeEnvelope(good)).not.toBeNull();
  });
});

/** Two server instances on one (fake) Postgres; each event's full form is in `store`, as the database would be. */
function twoInstances(extra: Partial<PostgresTransportOptions> = {}) {
  const pg = new FakePostgres();
  const store = new Map<string, WorkspaceEvent>();
  const make = (instanceId: string) => {
    const log = silent();
    const rehydrate = vi.fn(async (envelope: Envelope) => store.get(envelope.id) ?? null);
    const transport = new PostgresTransport({
      instanceId,
      createClient: pg.createClient,
      notify: (channel, payload) => pg.notify(channel, payload),
      rehydrate,
      log,
      ...extra,
    });
    const received: WorkspaceEvent[] = [];
    transport.subscribe((e) => received.push(e));
    return { transport, received, log, rehydrate };
  };
  const a = make("instance-a");
  const b = make("instance-b");
  /** Publishes through `side`, as `publishLeadChange` would after the write committed. */
  const publish = (side: typeof a, event: WorkspaceEvent) => {
    store.set(event.id, event);
    side.transport.publish(event);
  };
  const settle = async () => {
    await tick();
    await a.transport.settled();
    await b.transport.settled();
  };
  return { pg, store, a, b, publish, settle };
}

async function listening(...transports: PostgresTransport[]) {
  for (const t of transports) t.start();
  await tick();
  for (const t of transports) expect(t.state).toBe("listening");
}

describe("PostgresTransport: delivery", () => {
  it("delivers an event once on the instance that published it and once on every other instance", async () => {
    const { pg, a, b, publish, settle } = twoInstances();
    await listening(a.transport, b.transport);
    expect(pg.created.map((c) => c.queries)).toEqual([[`LISTEN ${LIVE_CHANNEL}`], [`LISTEN ${LIVE_CHANNEL}`]]);

    const event = leadChanged();
    publish(a, event);
    // Local listeners get it at once, before any round trip to Postgres.
    expect(a.received).toEqual([event]);
    await settle();
    expect(a.received).toEqual([event]); // its own notification was skipped
    expect(b.received).toEqual([event]); // rebuilt from the database
    expect(a.rehydrate).not.toHaveBeenCalled();
    expect(b.rehydrate).toHaveBeenCalledTimes(1);
    // What went over the wire is the small envelope.
    expect(pg.sent).toHaveLength(1);
    expect(pg.sent[0].channel).toBe(LIVE_CHANNEL);
    expect(JSON.parse(pg.sent[0].payload)).toEqual(toEnvelope(event, "instance-a"));

    const back = usersChanged();
    publish(b, back);
    await settle();
    expect(a.received).toEqual([event, back]);
    expect(b.received).toEqual([event, back]);
  });

  it("hands on every event type", async () => {
    const { a, b, publish, settle } = twoInstances();
    await listening(a.transport, b.transport);
    const events: WorkspaceEvent[] = [
      leadChanged(),
      usersChanged(),
      { type: "leads.imported", id: crypto.randomUUID(), batchId: BATCH_ID, reassigned: [] },
    ];
    for (const e of events) publish(a, e);
    await settle();
    expect(b.received).toEqual(events);
  });

  it("keeps the order envelopes arrived in, even when an earlier re-read is slower", async () => {
    const { a, b, publish, settle } = twoInstances();
    await listening(a.transport, b.transport);
    const first = leadChanged();
    const second = leadChanged();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = b.rehydrate.getMockImplementation()!;
    b.rehydrate.mockImplementation(async (envelope) => {
      if (envelope.id === first.id) await gate;
      return original(envelope);
    });
    publish(a, first);
    publish(a, second);
    await tick();
    expect(b.received).toEqual([]);
    release();
    await settle();
    expect(b.received.map((e) => e.id)).toEqual([first.id, second.id]);
  });

  it("drops envelopes it can't use and carries on", async () => {
    const { pg, a, b, publish, settle } = twoInstances();
    await listening(a.transport, b.transport);
    // Nothing to rebuild (the lead is gone, say).
    b.rehydrate.mockResolvedValueOnce(null);
    publish(a, leadChanged());
    // The database read fails.
    b.rehydrate.mockRejectedValueOnce(new Error("connection reset"));
    publish(a, leadChanged());
    // Not an envelope at all, and another channel.
    await pg.notify(LIVE_CHANNEL, "hello");
    pg.last.emit("notification", { channel: "other_channel", payload: encodeEnvelope(toEnvelope(usersChanged(), "x")) });
    const fine = usersChanged();
    publish(a, fine);
    await settle();
    expect(b.received).toEqual([fine]);
    expect(b.log.error).toHaveBeenCalledTimes(1);
    expect(b.log.error.mock.calls[0][0]).toContain("could not read event lead.changed");
    expect(b.log.warn).toHaveBeenCalledWith(expect.stringContaining("isn't a live-update envelope"));
  });

  it("an event too large for NOTIFY still reaches local screens, and is logged instead of sent", async () => {
    const { pg, a, b, publish, settle } = twoInstances();
    await listening(a.transport, b.transport);
    const huge = { ...usersChanged(), id: "x".repeat(NOTIFY_PAYLOAD_LIMIT) };
    publish(a, huge);
    await settle();
    expect(a.received).toEqual([huge]);
    expect(b.received).toEqual([]);
    expect(pg.sent).toEqual([]);
    expect(a.log.error).toHaveBeenCalledWith(expect.stringContaining("was not sent to other instances"), expect.any(EnvelopeTooLargeError));
  });

  it("a failed send is logged; local delivery is unaffected", async () => {
    const { pg, a, publish, settle } = twoInstances();
    await listening(a.transport);
    pg.down = true;
    const event = usersChanged();
    publish(a, event);
    await settle();
    expect(a.received).toEqual([event]);
    expect(a.log.error).toHaveBeenCalledWith(expect.stringContaining("could not send event users.changed"), expect.any(Error));
  });

  it("doesn't read the database for an instance with nobody streaming from it", async () => {
    const pg = new FakePostgres();
    const rehydrate = vi.fn(async () => null);
    const idle = new PostgresTransport({ instanceId: "idle", createClient: pg.createClient, notify: (c, p) => pg.notify(c, p), rehydrate, log: silent() });
    const busy = new PostgresTransport({ instanceId: "busy", createClient: pg.createClient, notify: (c, p) => pg.notify(c, p), rehydrate: async () => null, log: silent() });
    await listening(idle, busy);
    busy.publish(usersChanged());
    await tick();
    await idle.settled();
    expect(rehydrate).not.toHaveBeenCalled();
    // Once a stream opens, the next event is read and delivered.
    const received: WorkspaceEvent[] = [];
    idle.subscribe((e) => received.push(e));
    const event = usersChanged();
    rehydrate.mockResolvedValueOnce(event as never);
    busy.publish(event);
    await tick();
    await idle.settled();
    expect(rehydrate).toHaveBeenCalledTimes(1);
    expect(received).toEqual([event]);
  });

  it("delivers locally before it has ever connected", async () => {
    const { pg, a, publish } = twoInstances();
    const event = usersChanged();
    publish(a, event); // not started
    expect(a.received).toEqual([event]);
    expect(pg.sent).toHaveLength(1);
  });

  it("refuses a channel name that isn't a plain identifier", () => {
    const pg = new FakePostgres();
    expect(
      () =>
        new PostgresTransport({
          channel: 'x"; DROP TABLE leads; --',
          createClient: pg.createClient,
          notify: async () => {},
          rehydrate: async () => null,
        }),
    ).toThrow("channel");
  });
});

describe("PostgresTransport: losing the connection", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("reconnects with growing delays, logs once on loss and once on recovery, and keeps local delivery meanwhile", async () => {
    const { pg, a, b, publish } = twoInstances({ backoff: { initialMs: 1_000, maxMs: 4_000 } });
    a.transport.start();
    b.transport.start();
    await flush();
    expect(a.transport.state).toBe("listening");
    expect(a.log.info).toHaveBeenCalledWith(expect.stringContaining("listening on Postgres channel"));

    // Railway restarts Postgres: the server ends every connection.
    pg.down = true;
    const first = pg.created[0];
    first.drop();
    pg.created[1].drop();
    expect(a.transport.state).toBe("reconnecting");
    expect(first.ended).toBe(true);

    // While it is gone, this instance's own events still reach its screens.
    const local = usersChanged();
    publish(a, local);
    expect(a.received).toEqual([local]);

    // Retries at 1 s, then 2 s, then 4 s, then 4 s (the cap); each fails.
    const attempts = () => pg.created.length;
    const before = attempts();
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts()).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts()).toBe(before + 2); // a and b
    await vi.advanceTimersByTimeAsync(1_999);
    expect(attempts()).toBe(before + 2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts()).toBe(before + 4);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(attempts()).toBe(before + 6);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(attempts()).toBe(before + 8);
    expect(a.log.warn).toHaveBeenCalledTimes(1);
    expect(a.log.warn.mock.calls[0][0]).toContain("lost the Postgres listening connection");
    expect(a.log.warn.mock.calls[0][0]).toContain("terminating connection");

    // Postgres is back: the next attempt listens again.
    pg.down = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(a.transport.state).toBe("listening");
    expect(b.transport.state).toBe("listening");
    expect(pg.last.queries).toEqual([`LISTEN ${LIVE_CHANNEL}`]);
    expect(a.log.info).toHaveBeenCalledWith(expect.stringContaining("listening again"));
    expect(a.log.info.mock.calls.filter(([m]) => String(m).includes("listening again"))).toHaveLength(1);
    expect(a.log.warn).toHaveBeenCalledTimes(1);

    // And events cross instances again.
    const later = leadChanged();
    publish(a, later);
    await flush();
    await b.transport.settled();
    expect(b.received.map((e) => e.id)).toEqual([later.id]);

    // The delay starts from the beginning after a recovery.
    pg.down = true;
    const count = attempts();
    pg.created.filter((c) => c.connected).forEach((c) => c.drop());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts()).toBe(count + 2);
    expect(a.log.warn).toHaveBeenCalledTimes(2);
  });

  it("logs once when it can't connect at start-up, and once when it can", async () => {
    const { pg, a } = twoInstances({ backoff: { initialMs: 1_000, maxMs: 30_000 } });
    pg.down = true;
    a.transport.start();
    await flush();
    expect(a.transport.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
    expect(a.log.warn).toHaveBeenCalledTimes(1);
    expect(a.log.warn.mock.calls[0][0]).toContain("could not start listening");
    pg.down = false;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(a.transport.state).toBe("listening");
    expect(a.log.info).toHaveBeenCalledWith(expect.stringContaining("listening again"));
  });

  it("a connection that ended without an error is replaced too", async () => {
    const { pg, a } = twoInstances();
    a.transport.start();
    await flush();
    void pg.created[0].end();
    expect(a.transport.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.transport.state).toBe("listening");
    expect(pg.created).toHaveLength(2);
  });

  it("finds a connection that died silently with its ping", async () => {
    const { pg, a } = twoInstances({ pingIntervalMs: 30_000 });
    a.transport.start();
    await flush();
    const first = pg.created[0];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.queries).toEqual([`LISTEN ${LIVE_CHANNEL}`, "SELECT 1"]);
    expect(a.transport.state).toBe("listening");
    first.pingFails = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.transport.state).toBe("reconnecting");
    expect(first.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.transport.state).toBe("listening");
    expect(pg.created).toHaveLength(2);
  });

  it("close() unlistens and ends the connection, stops reconnecting, and publishing still works", async () => {
    const { pg, a, publish } = twoInstances();
    a.transport.start();
    await flush();
    const client = pg.created[0];
    await a.transport.close();
    expect(a.transport.state).toBe("closed");
    expect(client.queries).toEqual([`LISTEN ${LIVE_CHANNEL}`, `UNLISTEN ${LIVE_CHANNEL}`]);
    expect(client.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pg.created).toHaveLength(1);
    expect(a.log.warn).not.toHaveBeenCalled();
    // While the server drains, changes still reach this instance's screens and the others.
    const event = usersChanged();
    publish(a, event);
    expect(a.received).toEqual([event]);
    expect(pg.sent).toHaveLength(1);
    await a.transport.close(); // twice is fine
  });

  it("close() while waiting to reconnect cancels the retry", async () => {
    const { pg, a } = twoInstances();
    pg.down = true;
    a.transport.start();
    await flush();
    await a.transport.close();
    pg.down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pg.created).toHaveLength(1);
    expect(a.transport.state).toBe("closed");
  });
});

describe("start-up: which transport", () => {
  it("Postgres when DATABASE_URL is set, in-process otherwise, LIVE_TRANSPORT=inprocess forces in-process", () => {
    const url = "postgres://u:p@db.internal:5432/railway";
    expect(chooseLiveTransport({ DATABASE_URL: url })).toMatchObject({ kind: "postgres", connectionString: url });
    expect(chooseLiveTransport({ DATABASE_URL: `  ${url}  ` })).toMatchObject({ kind: "postgres", connectionString: url });
    expect(chooseLiveTransport({})).toMatchObject({ kind: "inprocess" });
    // The Playwright server sets DATABASE_URL to "".
    expect(chooseLiveTransport({ DATABASE_URL: "", PGLITE_DATA_DIR: "memory://" })).toMatchObject({ kind: "inprocess" });
    expect(chooseLiveTransport({ DATABASE_URL: url, LIVE_TRANSPORT: "inprocess" })).toEqual({
      kind: "inprocess",
      reason: "LIVE_TRANSPORT=inprocess",
    });
    expect(chooseLiveTransport({ DATABASE_URL: url, LIVE_TRANSPORT: " InProcess " })).toMatchObject({ kind: "inprocess" });
    // Unknown values are ignored (and said so), never silently a different transport.
    const typo = chooseLiveTransport({ DATABASE_URL: url, LIVE_TRANSPORT: "redis" });
    expect(typo).toMatchObject({ kind: "postgres" });
    expect(typo.reason).toContain("LIVE_TRANSPORT=redis is not a known value");
  });
});

function fakeProcess() {
  const handlers = new Map<NodeJS.Signals, () => void>();
  let others = 0;
  const proc = {
    pid: 4242,
    once: vi.fn((signal: NodeJS.Signals, listener: () => void) => {
      handlers.set(signal, listener);
    }),
    listenerCount: vi.fn(() => others),
    kill: vi.fn(),
  } satisfies ShutdownProcess;
  return {
    proc,
    handlers,
    setOtherListeners: (n: number) => {
      others = n;
    },
  };
}

describe("start-up: installing", () => {
  afterEach(() => {
    resetInstalledLiveTransport();
    setEventTransport(new InProcessTransport());
  });

  it("without DATABASE_URL keeps the in-process bus and opens no connection", () => {
    const pg = new FakePostgres();
    const log = silent();
    const choice = installLiveTransport({ env: { DATABASE_URL: "" }, createClient: pg.createClient, proc: fakeProcess().proc, log });
    expect(choice.kind).toBe("inprocess");
    expect(installedLiveTransport()).toBeUndefined();
    expect(pg.created).toHaveLength(0);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("in-process event bus"));
  });

  it("LIVE_TRANSPORT=inprocess keeps the in-process bus even with Postgres", () => {
    const pg = new FakePostgres();
    installLiveTransport({
      env: { DATABASE_URL: "postgres://x@h/db", LIVE_TRANSPORT: "inprocess" },
      createClient: pg.createClient,
      proc: fakeProcess().proc,
      log: silent(),
    });
    expect(installedLiveTransport()).toBeUndefined();
    expect(pg.created).toHaveLength(0);
  });

  it("with DATABASE_URL installs the Postgres transport once, routes publishing through it and closes it on SIGTERM", async () => {
    const pg = new FakePostgres();
    const execute = vi.fn(async () => ({ rows: [] }));
    const db = async () => ({ execute }) as unknown as Database;
    const { proc, handlers, setOtherListeners } = fakeProcess();
    const options = { env: { DATABASE_URL: "postgres://x@h/db" }, createClient: pg.createClient, db, proc, log: silent() };
    installLiveTransport(options);
    const transport = installedLiveTransport()!;
    expect(transport).toBeInstanceOf(PostgresTransport);
    await tick();
    expect(transport.state).toBe("listening");

    // Installing again (a second register() call) changes nothing.
    installLiveTransport(options);
    expect(installedLiveTransport()).toBe(transport);
    expect(pg.created).toHaveLength(1);

    // The app's publish functions now go through it: local listeners and pg_notify.
    const received: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => received.push(e));
    const event = publishUsersChanged({ pendingCount: 1, subjectId: null });
    stop();
    expect(received).toEqual([event]);
    await tick();
    expect(execute).toHaveBeenCalledTimes(1);

    // Deploy: SIGTERM stops listening. Next.js also handles the signal, so it isn't raised again.
    expect([...handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    setOtherListeners(1);
    handlers.get("SIGTERM")!();
    await tick();
    expect(transport.state).toBe("closed");
    expect(pg.created[0].queries).toContain(`UNLISTEN ${LIVE_CHANNEL}`);
    expect(pg.created[0].ended).toBe(true);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("raises the signal again after closing when nothing else handles it, so the process still ends", async () => {
    const closed = vi.fn(async () => {});
    const { proc, handlers } = fakeProcess();
    closeOnShutdown({ close: closed }, proc);
    handlers.get("SIGINT")!();
    await tick();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith(4242, "SIGINT");
  });
});

