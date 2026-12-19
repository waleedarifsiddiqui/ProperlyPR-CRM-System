import { EventEmitter } from "node:events";
import type { ListenClient, Notification } from "@/server/events-postgres";

/**
 * A stand-in for a Postgres server's LISTEN/NOTIFY, for testing
 * PostgresTransport without a real database (PGlite has a single connection,
 * so it can't deliver a NOTIFY from one connection to another).
 *
 * `notify()` is what `select pg_notify(channel, payload)` through the pool
 * does: every connected client that has run `LISTEN channel` gets a
 * "notification" event, asynchronously, like a real server.
 */
export class FakePostgres {
  readonly clients = new Set<FakeClient>();
  /** Every client ever created, in order. */
  readonly created: FakeClient[] = [];
  /** While true, new connections are refused. */
  down = false;
  /** Payloads sent with notify(), per channel. */
  readonly sent: { channel: string; payload: string }[] = [];

  createClient = (): FakeClient => {
    const client = new FakeClient(this);
    this.created.push(client);
    return client;
  };

  async notify(channel: string, payload: string): Promise<void> {
    if (this.down) throw new Error("connect ECONNREFUSED");
    this.sent.push({ channel, payload });
    for (const client of this.clients) {
      if (client.connected && client.listening.has(channel)) {
        queueMicrotask(() => client.emit("notification", { channel, payload } satisfies Notification));
      }
    }
  }

  /** The newest client. */
  get last(): FakeClient {
    return this.created[this.created.length - 1];
  }
}

export class FakeClient extends EventEmitter implements ListenClient {
  connected = false;
  ended = false;
  readonly listening = new Set<string>();
  readonly queries: string[] = [];
  /** Makes `SELECT 1` (the transport's ping) fail, as on a dead connection. */
  pingFails = false;

  constructor(private readonly server: FakePostgres) {
    super();
  }

  async connect(): Promise<void> {
    if (this.server.down) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
    this.connected = true;
    this.server.clients.add(this);
  }

  async query(text: string): Promise<void> {
    this.queries.push(text);
    if (!this.connected) throw new Error("Client was closed and is not queryable");
    if (text === "SELECT 1" && this.pingFails) throw new Error("Query read timeout");
    const listen = /^LISTEN (\w+)$/.exec(text);
    if (listen) this.listening.add(listen[1]);
    const unlisten = /^UNLISTEN (\w+)$/.exec(text);
    if (unlisten) this.listening.delete(unlisten[1]);
  }

  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.connected = false;
    this.listening.clear();
    this.server.clients.delete(this);
    this.emit("end");
  }

  /** The server goes away (restart, network): the pg client emits "error". */
  drop(message = "terminating connection due to administrator command"): void {
    this.connected = false;
    this.listening.clear();
    this.server.clients.delete(this);
    this.emit("error", new Error(message));
  }
}

/** Lets queued microtasks and one macrotask turn run (notifications are async). */
export async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
