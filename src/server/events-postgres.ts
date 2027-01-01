import { isUuid } from "@/lib/lead-query";
import {
  InProcessTransport,
  MAX_NOTIFIED_USERS,
  type EventListener,
  type EventTransport,
  type WorkspaceEvent,
} from "./events";

/**
 * Live updates across server instances (unit 1.10): an `EventTransport` on
 * Postgres LISTEN/NOTIFY.
 *
 * Each server instance keeps one dedicated connection that runs
 * `LISTEN properlypr_live`. Publishing an event:
 *
 *   1. delivers it at once to this instance's own listeners (its open
 *      `/api/events` streams), exactly as the in-process bus does;
 *   2. sends a small envelope with `pg_notify` through the app's normal
 *      connection pool (outside any transaction, so it is delivered at once;
 *      events are published after the write has committed).
 *
 * Every listening instance receives the envelope. The instance that sent it
 * skips it (the envelope carries its `origin` instance id), so its listeners
 * get each event exactly once, from step 1. The others rebuild the full event
 * from the database (`rehydrate`, see src/server/live-transport.ts) and
 * deliver it to their listeners; `eventForViewer` then filters it per person
 * as before.
 *
 * Why an envelope: NOTIFY payloads must be shorter than 8000 bytes, and a
 * lead summary with its change note, or an import's list of reassigned leads,
 * can be longer. The envelope holds ids only:
 *
 *   lead.changed    lead id, timeline entry id, previous rep id, trashed
 *                   (the lead summary and the change are re-read); unit
 *                   3.5: `comment`, the id is a comment's (re-read with the
 *                   people its mentions let in)
 *   users.changed   pending count, subject id (small; sent as they are)
 *   leads.imported  batch id (`reassigned` is re-read from import_batches)
 *   call.changed    call id (its lead, the lead's rep and its agent are
 *                   re-read, unit 2.3)
 *   conversation.changed  lead id (its rep is re-read, unit 2.9)
 *   task.changed    lead id and the tasks' owner ids (the lead's rep is
 *                   re-read, unit 3.1a)
 *   tasks.seen      the person who looked at their bell (unit 3.1b; sent
 *                   as it is, nothing to re-read)
 *   notification.changed  the people whose notifications changed (unit
 *                   3.2a; at most 50 ids, sent as they are)
 *   mailbox.changed whether the shared mailbox is connected (unit 2.15;
 *                   sent as it is, nothing to re-read)
 *
 * Envelopes from other instances are handled one at a time, in the order they
 * arrive, so a slow re-read can't reorder two changes to the same lead.
 *
 * Failure behaviour: if the listening connection drops (Railway restarts
 * Postgres now and then), the transport logs once, reconnects with
 * exponential backoff and logs once more when it is listening again. A ping
 * on the connection every 30 s finds a connection that died silently.
 * Meanwhile this instance's own events still reach its own screens, and
 * publishing still sends envelopes (through the pool). Events other instances
 * send while this one isn't listening are missed; its screens catch up on
 * their next change or refresh. A failed send is logged and the write it
 * describes is unaffected.
 */

/** Postgres refuses a NOTIFY payload of 8000 bytes or more. */
export const NOTIFY_PAYLOAD_LIMIT = 8000;
/** The channel the app's instances use. */
export const LIVE_CHANNEL = "properlypr_live";

export type Envelope =
  | {
      v: 1;
      type: "lead.changed";
      id: string;
      origin: string;
      leadId: string;
      /** The `lead_status_history` row the change wrote. */
      changeId: string;
      previousAssignedRepId: string | null;
      trashed?: true;
      /** Unit 3.5: `changeId` is a `lead_comments` row (a comment change), not a timeline row. */
      comment?: true;
    }
  | {
      v: 1;
      type: "users.changed";
      id: string;
      origin: string;
      pendingCount: number;
      subjectId: string | null;
    }
  | {
      v: 1;
      type: "leads.imported";
      id: string;
      origin: string;
      batchId: string;
    }
  | {
      v: 1;
      type: "call.changed";
      id: string;
      origin: string;
      /** The call (unit 2.3); its lead, the lead's rep and its agent are re-read. */
      callId: string;
    }
  | {
      v: 1;
      type: "conversation.changed";
      id: string;
      origin: string;
      /** The lead (unit 2.9); its rep is re-read. */
      leadId: string;
    }
  | {
      v: 1;
      type: "task.changed";
      id: string;
      origin: string;
      /** The lead (unit 3.1a); its rep is re-read. */
      leadId: string;
      /** The owners of the tasks that changed (ids only, at most `MAX_TASK_OWNERS`). */
      ownerIds: string[];
    }
  | {
      v: 1;
      type: "tasks.seen";
      id: string;
      origin: string;
      /** The person who looked at their bell (unit 3.1b); sent as it is. */
      userId: string;
    }
  | {
      v: 1;
      type: "notification.changed";
      id: string;
      origin: string;
      /** Whose notifications changed (unit 3.2a); sent as they are, at most `MAX_NOTIFIED_USERS`. */
      userIds: string[];
    }
  | {
      v: 1;
      type: "mailbox.changed";
      id: string;
      origin: string;
      /** Whether the shared mailbox is connected now (unit 2.15); sent as it is. */
      connected: boolean;
    };

/**
 * At most this many owner ids travel in a `task.changed` envelope (37 bytes
 * each, so the envelope stays far under the NOTIFY limit). A lead's open
 * tasks belong to one or two people in practice.
 */
export const MAX_TASK_OWNERS = 50;

export class EnvelopeTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`A live-update envelope is ${bytes} bytes; NOTIFY payloads must be under ${NOTIFY_PAYLOAD_LIMIT}.`);
    this.name = "EnvelopeTooLargeError";
  }
}

/** The envelope for an event: ids only, see the module comment. */
export function toEnvelope(event: WorkspaceEvent, origin: string): Envelope {
  switch (event.type) {
    case "lead.changed":
      return {
        v: 1,
        type: "lead.changed",
        id: event.id,
        origin,
        leadId: event.lead.id,
        changeId: event.change.id,
        previousAssignedRepId: event.previousAssignedRepId,
        ...(event.trashed ? { trashed: true as const } : {}),
        ...(event.change.kind === "comment" ? { comment: true as const } : {}),
      };
    case "users.changed":
      return {
        v: 1,
        type: "users.changed",
        id: event.id,
        origin,
        pendingCount: event.pendingCount,
        subjectId: event.subjectId,
      };
    case "leads.imported":
      return { v: 1, type: "leads.imported", id: event.id, origin, batchId: event.batchId };
    case "call.changed":
      return { v: 1, type: "call.changed", id: event.id, origin, callId: event.callId };
    case "conversation.changed":
      return { v: 1, type: "conversation.changed", id: event.id, origin, leadId: event.leadId };
    case "task.changed":
      return { v: 1, type: "task.changed", id: event.id, origin, leadId: event.leadId, ownerIds: event.ownerIds.slice(0, MAX_TASK_OWNERS) };
    case "tasks.seen":
      return { v: 1, type: "tasks.seen", id: event.id, origin, userId: event.userId };
    case "notification.changed":
      return { v: 1, type: "notification.changed", id: event.id, origin, userIds: event.userIds.slice(0, MAX_NOTIFIED_USERS) };
    case "mailbox.changed":
      return { v: 1, type: "mailbox.changed", id: event.id, origin, connected: event.connected };
  }
}

/** JSON for `pg_notify`. Throws `EnvelopeTooLargeError` if Postgres would refuse it. */
export function encodeEnvelope(envelope: Envelope): string {
  const payload = JSON.stringify(envelope);
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes >= NOTIFY_PAYLOAD_LIMIT) throw new EnvelopeTooLargeError(bytes);
  return payload;
}

const MAX_ID_LENGTH = 200;

function isShortString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isUuidOrNull(value: unknown): value is string | null {
  return value === null || isUuid(value);
}

/** Reads a NOTIFY payload; null for anything that isn't a valid envelope. */
export function decodeEnvelope(payload: string | undefined): Envelope | null {
  if (!payload) return null;
  let data: unknown;
  try {
    data = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const e = data as Record<string, unknown>;
  if (e.v !== 1 || !isShortString(e.id) || !isShortString(e.origin)) return null;
  const base = { v: 1 as const, id: e.id, origin: e.origin };
  switch (e.type) {
    case "lead.changed":
      if (!isUuid(e.leadId) || !isUuid(e.changeId) || !isUuidOrNull(e.previousAssignedRepId)) return null;
      if (e.trashed !== undefined && e.trashed !== true) return null;
      if (e.comment !== undefined && e.comment !== true) return null;
      return {
        ...base,
        type: "lead.changed",
        leadId: e.leadId,
        changeId: e.changeId,
        previousAssignedRepId: e.previousAssignedRepId,
        ...(e.trashed ? { trashed: true as const } : {}),
        ...(e.comment ? { comment: true as const } : {}),
      };
    case "users.changed":
      if (typeof e.pendingCount !== "number" || !Number.isInteger(e.pendingCount) || e.pendingCount < 0) return null;
      if (!isUuidOrNull(e.subjectId)) return null;
      return { ...base, type: "users.changed", pendingCount: e.pendingCount, subjectId: e.subjectId };
    case "leads.imported":
      if (!isUuid(e.batchId)) return null;
      return { ...base, type: "leads.imported", batchId: e.batchId };
    case "call.changed":
      if (!isUuid(e.callId)) return null;
      return { ...base, type: "call.changed", callId: e.callId };
    case "conversation.changed":
      if (!isUuid(e.leadId)) return null;
      return { ...base, type: "conversation.changed", leadId: e.leadId };
    case "task.changed":
      if (!isUuid(e.leadId)) return null;
      if (!Array.isArray(e.ownerIds) || e.ownerIds.length > MAX_TASK_OWNERS || !e.ownerIds.every(isUuid)) return null;
      return { ...base, type: "task.changed", leadId: e.leadId, ownerIds: e.ownerIds as string[] };
    case "tasks.seen":
      if (!isUuid(e.userId)) return null;
      return { ...base, type: "tasks.seen", userId: e.userId };
    case "notification.changed":
      if (!Array.isArray(e.userIds) || e.userIds.length > MAX_NOTIFIED_USERS || !e.userIds.every(isUuid)) return null;
      return { ...base, type: "notification.changed", userIds: e.userIds as string[] };
    case "mailbox.changed":
      if (typeof e.connected !== "boolean") return null;
      return { ...base, type: "mailbox.changed", connected: e.connected };
    default:
      return null;
  }
}

/** What a NOTIFY looks like to a `pg` client. */
export interface Notification {
  channel: string;
  payload?: string;
}

/**
 * The part of a `pg` `Client` the transport uses: one dedicated connection
 * that holds the LISTEN. Tests pass a fake.
 */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(text: string): Promise<unknown>;
  end(): Promise<unknown>;
  on(event: "notification", listener: (message: Notification) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export type LiveLog = Pick<Console, "info" | "warn" | "error">;

export interface PostgresTransportOptions {
  /** Opens a new, not yet connected, listening client. */
  createClient: () => ListenClient;
  /** Runs `select pg_notify(channel, payload)` through the app's pool. */
  notify: (channel: string, payload: string) => Promise<void>;
  /** Rebuilds the full event from another instance's envelope; null to drop it. */
  rehydrate: (envelope: Envelope) => Promise<WorkspaceEvent | null>;
  channel?: string;
  /** Identifies this instance in the envelopes it sends. */
  instanceId?: string;
  /** Reconnect delays: initial, doubled after each failure, up to max. */
  backoff?: { initialMs: number; maxMs: number };
  /** How often to check the listening connection is still alive. */
  pingIntervalMs?: number;
  log?: LiveLog;
}

export type LiveTransportState = "idle" | "connecting" | "listening" | "reconnecting" | "closed";

const CHANNEL_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export class PostgresTransport implements EventTransport {
  readonly channel: string;
  readonly instanceId: string;

  private readonly local = new InProcessTransport();
  private readonly options: PostgresTransportOptions;
  private readonly log: LiveLog;
  private readonly backoff: { initialMs: number; maxMs: number };
  private readonly pingIntervalMs: number;

  private client: ListenClient | null = null;
  private currentState: LiveTransportState = "idle";
  private failures = 0;
  /** A loss (or a failed first connection) has been logged and not yet recovered from. */
  private outage = false;
  private everListened = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: PostgresTransportOptions) {
    this.options = options;
    this.channel = options.channel ?? LIVE_CHANNEL;
    if (!CHANNEL_NAME.test(this.channel)) throw new Error(`Not a usable channel name: ${this.channel}`);
    this.instanceId = options.instanceId ?? crypto.randomUUID();
    this.log = options.log ?? console;
    this.backoff = options.backoff ?? { initialMs: 1_000, maxMs: 30_000 };
    this.pingIntervalMs = options.pingIntervalMs ?? 30_000;
  }

  get state(): LiveTransportState {
    return this.currentState;
  }

  /** Listeners on this instance (the open streams). */
  get size(): number {
    return this.local.size;
  }

  /** Opens the listening connection (in the background). */
  start(): void {
    if (this.currentState !== "idle") return;
    void this.connect();
  }

  publish(event: WorkspaceEvent): void {
    // This instance's own screens first, straight away, whatever the
    // connection is doing.
    this.local.publish(event);
    let payload: string;
    try {
      payload = encodeEnvelope(toEnvelope(event, this.instanceId));
    } catch (error) {
      this.log.error(`Live updates: event ${event.type} ${event.id} was not sent to other instances`, error);
      return;
    }
    this.options.notify(this.channel, payload).catch((error: unknown) => {
      this.log.error(`Live updates: could not send event ${event.type} ${event.id} to other instances`, error);
    });
  }

  subscribe(listener: EventListener): () => void {
    return this.local.subscribe(listener);
  }

  /** Resolves when every envelope received so far has been handled. */
  async settled(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.queue;
      await seen;
    } while (seen !== this.queue);
  }

  /**
   * Stops listening (at shutdown). Publishing keeps working: local delivery,
   * and envelopes for the other instances through the pool, so changes made
   * while the server drains still reach everyone.
   */
  async close(): Promise<void> {
    if (this.currentState === "closed") return;
    const wasListening = this.currentState === "listening";
    this.currentState = "closed";
    this.clearTimers();
    const client = this.client;
    this.client = null;
    if (client) {
      if (wasListening) await client.query(`UNLISTEN ${this.channel}`).catch(() => {});
      await client.end().catch(() => {});
    }
    this.log.info(`Live updates: stopped listening on Postgres channel ${this.channel}.`);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
  }

  private async connect(): Promise<void> {
    if (this.currentState === "closed") return;
    this.currentState = this.everListened ? "reconnecting" : "connecting";
    let client: ListenClient;
    try {
      client = this.options.createClient();
    } catch (error) {
      this.retry(error);
      return;
    }
    this.client = client;
    // Listeners first: a pg client with no "error" listener crashes the process.
    client.on("error", (error) => this.lost(client, error));
    client.on("end", () => this.lost(client, null));
    client.on("notification", (message) => this.receive(message));
    try {
      await client.connect();
      await client.query(`LISTEN ${this.channel}`);
    } catch (error) {
      this.lost(client, error);
      return;
    }
    if (this.client !== client) return; // lost or closed meanwhile
    this.currentState = "listening";
    this.failures = 0;
    if (this.outage) {
      this.outage = false;
      this.log.info(`Live updates: listening again on Postgres channel ${this.channel}.`);
    } else if (!this.everListened) {
      this.log.info(`Live updates: listening on Postgres channel ${this.channel} (instance ${this.instanceId}).`);
    }
    this.everListened = true;
    this.pingTimer = setInterval(() => {
      client.query("SELECT 1").catch((error: unknown) => this.lost(client, error));
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  /** The listening connection failed or ended: drop it and try again later. */
  private lost(client: ListenClient, error: unknown): void {
    if (this.client !== client) return; // an old connection, already handled
    this.client = null;
    this.clearTimers();
    client.end().catch(() => {});
    if (this.currentState === "closed") return;
    this.retry(error);
  }

  private retry(error: unknown): void {
    if (!this.outage) {
      this.outage = true;
      const reason = error instanceof Error ? error.message : error ? String(error) : "the connection ended";
      this.log.warn(
        this.everListened
          ? `Live updates: lost the Postgres listening connection (${reason}). Reconnecting; until then changes made on other instances don't reach this one's screens.`
          : `Live updates: could not start listening on Postgres (${reason}). Retrying; until then changes made on other instances don't reach this one's screens.`,
      );
    }
    this.currentState = "reconnecting";
    const delay = Math.min(this.backoff.maxMs, this.backoff.initialMs * 2 ** this.failures);
    this.failures += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private receive(message: Notification): void {
    if (message.channel !== this.channel) return;
    const envelope = decodeEnvelope(message.payload);
    if (!envelope) {
      this.log.warn("Live updates: ignored a notification that isn't a live-update envelope.");
      return;
    }
    // Our own event: the listeners here already had it from publish().
    if (envelope.origin === this.instanceId) return;
    this.queue = this.queue.then(() => this.deliver(envelope));
  }

  private async deliver(envelope: Envelope): Promise<void> {
    // Nobody on this instance is streaming: nothing to deliver, so skip the read.
    if (this.local.size === 0) return;
    try {
      const event = await this.options.rehydrate(envelope);
      if (event) this.local.publish(event);
    } catch (error) {
      this.log.error(`Live updates: could not read event ${envelope.type} ${envelope.id} from another instance`, error);
    }
  }
}
