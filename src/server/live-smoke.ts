/**
 * `npm run live:smoke`: checks that live updates cross server instances on a
 * real Postgres database (unit 1.10).
 *
 * Opens two independent Postgres transports in this process, as two server
 * instances would (each with its own pool and its own LISTEN connection), on
 * a private channel of its own so running app instances never see its
 * events. It publishes through one and requires the other to receive each
 * event within the budget (2 seconds, or LIVE_SMOKE_WITHIN_MS), rebuilt from
 * the database as a real instance would:
 *
 *   - users.changed, both ways;
 *   - lead.changed for the latest timeline entry of a lead (re-reads the lead
 *     and the entry), if there is one;
 *   - leads.imported for the latest import (re-reads its reassignments), if
 *     there is one.
 *
 * The budget measures delivery, not connection set-up: before the timed checks
 * both sides warm up (a `select 1` through each pool, then one untimed event
 * each way on the private channel), and right before each check both pools run
 * `select 1` again, since pg closes connections idle for 10 s. A check that
 * misses the budget keeps waiting a while and says whether the event arrived
 * late (slow link) or never (lost).
 *
 * It also checks that neither side receives its own event twice. It writes
 * nothing to the database. Exit code 0 when everything passed, 1 otherwise.
 * Needs DATABASE_URL (see docs/deployment.md for running it against Railway).
 */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { desc, eq, isNull, sql } from "drizzle-orm";
import { createDatabase, describeDatabase, type DatabaseHandle } from "@/db/client";
import { loadScriptEnv } from "@/db/load-env";
import { importBatches, leadStatusHistory, leads } from "@/db/schema";
import type { WorkspaceEvent } from "./events";
import type { PostgresTransport } from "./events-postgres";
import { createPostgresTransport, rehydrateEvent } from "./live-transport";

const DEFAULT_WITHIN_MS = 2_000;
const START_TIMEOUT_MS = 15_000;
const WARM_UP_TIMEOUT_MS = 15_000;
/** After a missed budget, how much longer to wait to tell "late" from "lost". */
const LATE_WAIT_MS = 10_000;

/** The per-check budget: LIVE_SMOKE_WITHIN_MS (a positive whole number of ms) or 2000. */
function parseWithinMs(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return DEFAULT_WITHIN_MS;
  const n = Number(value.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

let withinMs = DEFAULT_WITHIN_MS;
const quiet = { info: () => {}, warn: console.warn, error: console.error };

interface Side {
  name: string;
  handle: DatabaseHandle;
  transport: PostgresTransport;
  received: WorkspaceEvent[];
  /** When each event id first reached this side's listener (Date.now()). */
  arrivedAt: Map<string, number>;
}

function openSide(name: string, connectionString: string, channel: string): Side {
  const handle = createDatabase({ driver: "pg", connectionString });
  const received: WorkspaceEvent[] = [];
  const arrivedAt = new Map<string, number>();
  // The same wiring as a server instance (createPostgresTransport), on this
  // side's own pool and a private channel.
  const transport = createPostgresTransport(connectionString, { db: async () => handle.db, channel, log: quiet });
  transport.subscribe((event) => {
    if (!arrivedAt.has(event.id)) arrivedAt.set(event.id, Date.now());
    received.push(event);
  });
  return { name, handle, transport, received, arrivedAt };
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

const results: { name: string; ok: boolean; detail: string }[] = [];

function report(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
}

/** A live connection in each side's pool (untimed), so a check times delivery only. */
async function warmPools(...sides: Side[]): Promise<void> {
  await Promise.all(sides.map((side) => side.handle.db.execute(sql`select 1`)));
}

/** Publishes through `from`; `to` must receive the same event within the budget. */
async function check(name: string, from: Side, to: Side, event: WorkspaceEvent): Promise<void> {
  await warmPools(from, to);
  const started = Date.now();
  from.transport.publish(event);
  // Judged on the time the listener got it, not on when the poll noticed.
  await waitFor(() => to.arrivedAt.has(event.id), withinMs);
  if (!to.arrivedAt.has(event.id) || to.arrivedAt.get(event.id)! - started > withinMs) {
    await waitFor(() => to.arrivedAt.has(event.id), LATE_WAIT_MS);
    const at = to.arrivedAt.get(event.id);
    report(
      name,
      false,
      at === undefined
        ? `${to.name} did not receive it within ${withinMs} ms, nor in the ${LATE_WAIT_MS} ms after (lost)`
        : `${to.name} did not receive it within ${withinMs} ms; it arrived late, after ${at - started} ms`,
    );
    return;
  }
  const ms = to.arrivedAt.get(event.id)! - started;
  // Give a duplicate the chance to show up before counting.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const atTarget = to.received.filter((e) => e.id === event.id);
  const atSource = from.received.filter((e) => e.id === event.id);
  if (atTarget.length !== 1 || atSource.length !== 1) {
    report(name, false, `received ${atTarget.length}x by ${to.name} and ${atSource.length}x by ${from.name}; expected once each`);
    return;
  }
  if (!isDeepStrictEqual(atTarget[0], event)) {
    report(name, false, `${to.name} rebuilt a different event:\n${JSON.stringify(atTarget[0])}\nexpected\n${JSON.stringify(event)}`);
    return;
  }
  report(name, true, `${from.name} -> ${to.name} in ${ms} ms, rebuilt identically, delivered once on each side`);
}

async function main(): Promise<number> {
  loadScriptEnv();
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    console.error("live:smoke needs DATABASE_URL (a Postgres database). See docs/deployment.md.");
    return 1;
  }
  const within = parseWithinMs(process.env.LIVE_SMOKE_WITHIN_MS);
  if (within === null) {
    console.error(`LIVE_SMOKE_WITHIN_MS must be a positive whole number of milliseconds (got "${process.env.LIVE_SMOKE_WITHIN_MS}").`);
    return 1;
  }
  withinMs = within;
  const channel = `properlypr_live_smoke_${randomBytes(6).toString("hex")}`;
  console.log(
    `Live updates smoke test on ${describeDatabase({ driver: "pg", connectionString })}, channel ${channel}, budget ${withinMs} ms per check`,
  );

  const a = openSide("A", connectionString, channel);
  const b = openSide("B", connectionString, channel);
  try {
    a.transport.start();
    b.transport.start();
    const listening = await waitFor(
      () => a.transport.state === "listening" && b.transport.state === "listening",
      START_TIMEOUT_MS,
    );
    if (!listening) {
      report("listen", false, `not both listening after ${START_TIMEOUT_MS} ms (A: ${a.transport.state}, B: ${b.transport.state})`);
      return 1;
    }
    report("listen", true, "two independent connections are listening");

    // Warm-up, untimed: open each pool's connection, then one event each way.
    const warmStarted = Date.now();
    await warmPools(a, b);
    const poolsMs = Date.now() - warmStarted;
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      const id = crypto.randomUUID();
      from.transport.publish({ type: "users.changed", id, pendingCount: 0, subjectId: null });
      if (!(await waitFor(() => to.received.some((e) => e.id === id), WARM_UP_TIMEOUT_MS))) {
        report("warm-up", false, `an event from ${from.name} did not reach ${to.name} within ${WARM_UP_TIMEOUT_MS} ms`);
        return 1;
      }
    }
    console.log(`Warm-up took ${Date.now() - warmStarted} ms (pools ${poolsMs} ms, one event each way after that); timed checks follow.`);

    await check("users.changed", a, b, {
      type: "users.changed",
      id: crypto.randomUUID(),
      pendingCount: 0,
      subjectId: null,
    });
    await check("users.changed (other way)", b, a, {
      type: "users.changed",
      id: crypto.randomUUID(),
      pendingCount: 0,
      subjectId: null,
    });

    const [entry] = await a.handle.db
      .select({ changeId: leadStatusHistory.id, leadId: leadStatusHistory.leadId })
      .from(leadStatusHistory)
      .innerJoin(leads, eq(leadStatusHistory.leadId, leads.id))
      .where(isNull(leads.deletedAt))
      .orderBy(desc(leadStatusHistory.createdAt))
      .limit(1);
    if (entry) {
      const event = await rehydrateEvent(a.handle.db, {
        v: 1,
        type: "lead.changed",
        id: crypto.randomUUID(),
        origin: "live-smoke",
        leadId: entry.leadId,
        changeId: entry.changeId,
        previousAssignedRepId: null,
      });
      if (event) await check("lead.changed (re-reads the lead)", a, b, event);
      else report("lead.changed (re-reads the lead)", false, "could not read the latest timeline entry's lead");
    } else {
      console.log("SKIP  lead.changed: the database has no leads yet");
    }

    const [batch] = await a.handle.db
      .select({ id: importBatches.id })
      .from(importBatches)
      .orderBy(desc(importBatches.createdAt))
      .limit(1);
    if (batch) {
      const event = await rehydrateEvent(a.handle.db, {
        v: 1,
        type: "leads.imported",
        id: crypto.randomUUID(),
        origin: "live-smoke",
        batchId: batch.id,
      });
      if (event) await check("leads.imported (re-reads the reassignments)", a, b, event);
      else report("leads.imported (re-reads the reassignments)", false, "could not read the latest import");
    } else {
      console.log("SKIP  leads.imported: the database has no imports yet");
    }
  } finally {
    await a.transport.close();
    await b.transport.close();
    await a.handle.close();
    await b.handle.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `${failed.length} check(s) failed.` : `All ${results.length} checks passed.`);
  return failed.length ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
