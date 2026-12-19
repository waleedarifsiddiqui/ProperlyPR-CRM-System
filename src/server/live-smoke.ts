/**
 * `npm run live:smoke`: checks that live updates cross server instances on a
 * real Postgres database (unit 1.10).
 *
 * Opens two independent Postgres transports in this process, as two server
 * instances would (each with its own pool and its own LISTEN connection), on
 * a private channel of its own so running app instances never see its
 * events. It publishes through one and requires the other to receive each
 * event within 2 seconds, rebuilt from the database as a real instance would:
 *
 *   - users.changed, both ways;
 *   - lead.changed for the latest timeline entry of a lead (re-reads the lead
 *     and the entry), if there is one;
 *   - leads.imported for the latest import (re-reads its reassignments), if
 *     there is one.
 *
 * It also checks that neither side receives its own event twice. It writes
 * nothing to the database. Exit code 0 when everything passed, 1 otherwise.
 * Needs DATABASE_URL (see docs/deployment.md for running it against Railway).
 */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { desc, eq, isNull } from "drizzle-orm";
import { createDatabase, describeDatabase, type DatabaseHandle } from "@/db/client";
import { loadScriptEnv } from "@/db/load-env";
import { importBatches, leadStatusHistory, leads } from "@/db/schema";
import type { WorkspaceEvent } from "./events";
import type { PostgresTransport } from "./events-postgres";
import { createPostgresTransport, rehydrateEvent } from "./live-transport";

const WITHIN_MS = 2_000;
const START_TIMEOUT_MS = 15_000;
const quiet = { info: () => {}, warn: console.warn, error: console.error };

interface Side {
  name: string;
  handle: DatabaseHandle;
  transport: PostgresTransport;
  received: WorkspaceEvent[];
}

function openSide(name: string, connectionString: string, channel: string): Side {
  const handle = createDatabase({ driver: "pg", connectionString });
  const received: WorkspaceEvent[] = [];
  // The same wiring as a server instance (createPostgresTransport), on this
  // side's own pool and a private channel.
  const transport = createPostgresTransport(connectionString, { db: async () => handle.db, channel, log: quiet });
  transport.subscribe((event) => received.push(event));
  return { name, handle, transport, received };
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

/** Publishes through `from`; `to` must receive the same event within 2 s. */
async function check(name: string, from: Side, to: Side, event: WorkspaceEvent): Promise<void> {
  const started = Date.now();
  from.transport.publish(event);
  const arrived = await waitFor(() => to.received.some((e) => e.id === event.id), WITHIN_MS);
  const ms = Date.now() - started;
  if (!arrived) {
    report(name, false, `${to.name} did not receive it within ${WITHIN_MS} ms`);
    return;
  }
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
  const channel = `properlypr_live_smoke_${randomBytes(6).toString("hex")}`;
  console.log(`Live updates smoke test on ${describeDatabase({ driver: "pg", connectionString })}, channel ${channel}`);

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
