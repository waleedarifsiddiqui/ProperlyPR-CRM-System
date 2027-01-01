import { sql } from "drizzle-orm";
import { Client } from "pg";
import { getDb, type Database } from "@/db/client";
import { loadCallChange } from "./call-audience";
import { loadCommentChange } from "./comment-reads";
import { setEventTransport, type WorkspaceEvent } from "./events";
import { PostgresTransport, type Envelope, type ListenClient, type LiveLog } from "./events-postgres";
import { loadChangeEntry, loadImportReassigned, loadSummary } from "./lead-summary";

/**
 * Choosing and installing the live-updates transport at server start-up
 * (src/instrumentation.ts, Node.js runtime only; unit 1.10).
 *
 * - `DATABASE_URL` set (Postgres: Railway, or a developer pointing at one):
 *   `PostgresTransport` (src/server/events-postgres.ts), so a change made
 *   through one server instance reaches browsers streaming from another.
 * - Otherwise (PGlite in `npm run dev`, Vitest and the Playwright server): the
 *   in-process bus that events.ts creates by itself. PGlite has one
 *   connection, so there is nothing to LISTEN across.
 * - `LIVE_TRANSPORT=inprocess` forces the in-process bus even with Postgres
 *   (debugging; a single instance only).
 */

type Env = Partial<Record<string, string | undefined>>;

export type LiveTransportChoice =
  | { kind: "postgres"; connectionString: string; reason: string }
  | { kind: "inprocess"; reason: string };

export function chooseLiveTransport(env: Env = process.env): LiveTransportChoice {
  const override = env.LIVE_TRANSPORT?.trim().toLowerCase();
  if (override === "inprocess") {
    return { kind: "inprocess", reason: "LIVE_TRANSPORT=inprocess" };
  }
  const ignored = override ? ` (LIVE_TRANSPORT=${override} is not a known value and was ignored)` : "";
  const url = env.DATABASE_URL?.trim();
  if (url) return { kind: "postgres", connectionString: url, reason: `DATABASE_URL is set${ignored}` };
  return { kind: "inprocess", reason: `no DATABASE_URL, embedded database${ignored}` };
}

/**
 * Rebuilds the full event from another instance's envelope, from the
 * database as it is now. Null when there is nothing to deliver: the lead or
 * its timeline entry is gone, the lead has since gone to Trash (that event
 * follows and hides it), or the import batch doesn't exist.
 *
 * A re-read lead can be newer than the change the envelope describes; the
 * browser keeps the newest copy by `version`, so that is fine.
 */
export async function rehydrateEvent(db: Database, envelope: Envelope): Promise<WorkspaceEvent | null> {
  switch (envelope.type) {
    case "users.changed":
      return {
        type: "users.changed",
        id: envelope.id,
        pendingCount: envelope.pendingCount,
        subjectId: envelope.subjectId,
      };
    case "leads.imported": {
      const reassigned = await loadImportReassigned(db, envelope.batchId);
      if (!reassigned) return null;
      return { type: "leads.imported", id: envelope.id, batchId: envelope.batchId, reassigned };
    }
    case "call.changed": {
      const change = await loadCallChange(db, envelope.callId);
      if (!change) return null;
      return { type: "call.changed", id: envelope.id, ...change };
    }
    case "conversation.changed": {
      // Unit 2.9: the lead's rep as it is now; nothing for a lead gone to Trash.
      const lead = await loadSummary(db, envelope.leadId);
      if (!lead) return null;
      return { type: "conversation.changed", id: envelope.id, leadId: lead.id, leadAssignedRepId: lead.assignedRepId };
    }
    case "task.changed": {
      // Unit 3.1a: the lead's rep as it is now. A lead since gone to Trash
      // still tells its tasks' owners (they may complete or delete them).
      const lead = await loadSummary(db, envelope.leadId, { includeDeleted: true });
      if (!lead) return null;
      return {
        type: "task.changed",
        id: envelope.id,
        leadId: lead.id,
        leadAssignedRepId: lead.assignedRepId,
        ownerIds: envelope.ownerIds,
      };
    }
    case "tasks.seen":
      // Unit 3.1b: the person's other screens recount their bell (the stream reads it).
      return { type: "tasks.seen", id: envelope.id, userId: envelope.userId };
    case "notification.changed":
      // Unit 3.2a: those people's streams recount their bell (the stream reads it).
      return { type: "notification.changed", id: envelope.id, userIds: envelope.userIds };
    case "mailbox.changed":
      // Unit 2.15: whether anyone can send now; nothing to re-read.
      return { type: "mailbox.changed", id: envelope.id, connected: envelope.connected };
    case "lead.changed": {
      const trashed = envelope.trashed === true;
      const lead = await loadSummary(db, envelope.leadId, { includeDeleted: trashed });
      if (!lead) return null;
      if (envelope.comment) {
        // Unit 3.5: a comment change, with who a mention lets see the lead now.
        const comment = await loadCommentChange(db, envelope.changeId, lead.id, lead.organizationName, lead.status);
        if (!comment) return null;
        return {
          type: "lead.changed",
          id: envelope.id,
          lead,
          change: comment.change,
          previousAssignedRepId: envelope.previousAssignedRepId,
          alsoVisibleTo: comment.alsoVisibleTo,
        };
      }
      const change = await loadChangeEntry(db, envelope.changeId, envelope.leadId, lead.organizationName);
      if (!change) return null;
      return {
        type: "lead.changed",
        id: envelope.id,
        lead,
        change,
        previousAssignedRepId: envelope.previousAssignedRepId,
        ...(trashed ? { trashed: true } : {}),
      };
    }
  }
}

/** A dedicated `pg` connection for LISTEN (not from the pool). */
export function createListenClient(connectionString: string): ListenClient {
  return new Client({
    connectionString,
    application_name: "properlypr-crm-live",
    keepAlive: true,
    connectionTimeoutMillis: 10_000,
    query_timeout: 10_000,
  });
}

/** Builds a Postgres transport on the app's database (not started). */
export function createPostgresTransport(
  connectionString: string,
  {
    db = getDb,
    createClient = () => createListenClient(connectionString),
    log,
    channel,
  }: { db?: () => Promise<Database>; createClient?: () => ListenClient; log?: LiveLog; channel?: string } = {},
): PostgresTransport {
  return new PostgresTransport({
    channel,
    createClient,
    // Through the pool, outside any transaction: delivered at once.
    notify: async (channel, payload) => {
      await (await db()).execute(sql`select pg_notify(${channel}, ${payload})`);
    },
    rehydrate: async (envelope) => rehydrateEvent(await db(), envelope),
    log,
  });
}

/** The parts of `process` the shutdown hook uses. */
export interface ShutdownProcess {
  pid: number;
  once(signal: NodeJS.Signals, listener: () => void): unknown;
  listenerCount(signal: NodeJS.Signals): number;
  kill(pid: number, signal: NodeJS.Signals): unknown;
}

/**
 * Stops listening on SIGTERM (a deploy or a restart) and SIGINT, so the
 * instance doesn't leave a LISTEN connection behind on Postgres. `next start`
 * handles the same signals itself (finishes requests, then exits); if nothing
 * else is listening for the signal, it is raised again so the process still
 * ends as Node would have ended it.
 */
export function closeOnShutdown(transport: { close(): Promise<void> }, proc: ShutdownProcess = process): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    proc.once(signal, () => {
      void transport
        .close()
        .catch(() => {})
        .finally(() => {
          if (proc.listenerCount(signal) === 0) proc.kill(proc.pid, signal);
        });
    });
  }
}

const globalForLive = globalThis as typeof globalThis & {
  __properlyprLiveTransport?: PostgresTransport;
};

export interface InstallOptions {
  env?: Env;
  createClient?: () => ListenClient;
  db?: () => Promise<Database>;
  proc?: ShutdownProcess;
  log?: LiveLog;
}

/**
 * Picks the transport (`chooseLiveTransport`) and, for Postgres, installs and
 * starts it once per process. Never waits for the connection: the server
 * starts even while Postgres is unreachable, and the transport keeps trying.
 */
export function installLiveTransport({
  env = process.env,
  createClient,
  db,
  proc = process,
  log = console,
}: InstallOptions = {}): LiveTransportChoice {
  const choice = chooseLiveTransport(env);
  if (choice.kind === "inprocess") {
    log.info(`Live updates: in-process event bus (${choice.reason}).`);
    return choice;
  }
  if (globalForLive.__properlyprLiveTransport) return choice;
  const transport = createPostgresTransport(choice.connectionString, { createClient, db, log });
  globalForLive.__properlyprLiveTransport = transport;
  setEventTransport(transport);
  transport.start();
  closeOnShutdown(transport, proc);
  return choice;
}

/** The installed Postgres transport, if any (tests). */
export function installedLiveTransport(): PostgresTransport | undefined {
  return globalForLive.__properlyprLiveTransport;
}

/** Forgets the installed transport (tests only). */
export function resetInstalledLiveTransport(): void {
  globalForLive.__properlyprLiveTransport = undefined;
}
