import { mkdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Assume } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { migrate as migrateNodePg } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { Pool } from "pg";
import * as schema from "./schema";

/**
 * Database access for the whole app.
 *
 * - `DATABASE_URL` set     -> Postgres through the `pg` driver (production).
 * - `DATABASE_URL` unset   -> PGlite, an embedded Postgres:
 *     - `PGLITE_DATA_DIR` if set (`memory://` means in memory),
 *     - in memory under Vitest / NODE_ENV=test,
 *     - otherwise persisted in `.data/dev/` (development).
 *
 * In production (`NODE_ENV=production`) the app refuses to fall back to an
 * embedded database silently: either `DATABASE_URL` or an explicit
 * `PGLITE_DATA_DIR` must be set.
 *
 * Application code calls `getDb()`. Only `src/server/*` should import this
 * module; the UI never queries the database directly.
 */

/**
 * The part of a raw `db.execute(sql\`...\`)` result that both drivers share:
 * `{ rows }`. Typed query-builder calls (`db.select()...`) are unaffected.
 */
export interface QueryResultHKT extends PgQueryResultHKT {
  type: RowsResult<Assume<this["row"], Record<string, unknown>>>;
}
interface RowsResult<TRow> {
  rows: TRow[];
}

/** The database type used everywhere, whichever driver is behind it. */
export type Database = PgDatabase<QueryResultHKT, typeof schema>;

export type DriverConfig =
  | { driver: "pg"; connectionString: string }
  /** `dataDir: undefined` means an in-memory database. */
  | { driver: "pglite"; dataDir: string | undefined };

export const DEV_DATA_DIR = ".data/dev";
export const IN_MEMORY = "memory://";
export const MIGRATIONS_FOLDER = path.join(process.cwd(), "drizzle");

type Env = Partial<Record<string, string | undefined>>;

export function resolveDriverConfig(env: Env = process.env): DriverConfig {
  const url = env.DATABASE_URL?.trim();
  if (url) return { driver: "pg", connectionString: url };

  const dir = env.PGLITE_DATA_DIR?.trim();
  if (dir) {
    return { driver: "pglite", dataDir: dir === IN_MEMORY ? undefined : dir };
  }

  if (env.NODE_ENV === "test" || env.VITEST) {
    return { driver: "pglite", dataDir: undefined };
  }

  if (env.NODE_ENV === "production") {
    throw new Error(
      "DATABASE_URL is not set. Production needs a Postgres connection string " +
        "(set PGLITE_DATA_DIR explicitly to run a production build on the embedded database).",
    );
  }

  return { driver: "pglite", dataDir: DEV_DATA_DIR };
}

/**
 * Which database a script is about to work on, for its first line of output:
 * "PGlite (.data/dev)" or "Postgres (host:port/name)". Never the password.
 */
export function describeDatabase(config: DriverConfig): string {
  if (config.driver === "pglite") {
    return `PGlite (${config.dataDir ?? "in memory"})`;
  }
  try {
    const url = new URL(config.connectionString);
    return `Postgres (${url.host}${url.pathname})`;
  } catch {
    return "Postgres";
  }
}

export interface DatabaseHandle {
  db: Database;
  driver: DriverConfig["driver"];
  /** Applies every migration in drizzle/ that has not run yet. */
  migrate(): Promise<void>;
  close(): Promise<void>;
}

export interface PoolErrorLog {
  warn(message: string): void;
}

/**
 * The `pg` Pool's "error" listener. An idle connection in the pool can die
 * (Postgres restarts, a proxy drops it); `pg` then removes it and opens a new
 * one on the next query, but emits "error" on the pool, and with no listener
 * Node treats that as an uncaught exception. This logs it instead, once per
 * burst: further errors within `quietMs` are only counted, and the next
 * message says how many there were.
 */
export function poolErrorLogger(
  log: PoolErrorLog = console,
  { quietMs = 60_000, now = Date.now }: { quietMs?: number; now?: () => number } = {},
): (error: Error) => void {
  let lastLoggedAt = -Infinity;
  let suppressed = 0;
  return (error) => {
    const at = now();
    if (at - lastLoggedAt < quietMs) {
      suppressed++;
      return;
    }
    const more = suppressed ? ` (${suppressed} more since the last message)` : "";
    suppressed = 0;
    lastLoggedAt = at;
    log.warn(
      `Database: an idle Postgres connection failed and was dropped; the pool opens a new one on the next query${more}. ${error?.message ?? String(error)}`,
    );
  };
}

export function createDatabase(
  config: DriverConfig = resolveDriverConfig(),
): DatabaseHandle {
  if (config.driver === "pg") {
    const pool = new Pool({
      connectionString: config.connectionString,
      // Fail instead of waiting forever when the host can't be reached.
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", poolErrorLogger());
    const db = drizzleNodePg({ client: pool, schema });
    return {
      db,
      driver: "pg",
      migrate: () => migrateNodePg(db, { migrationsFolder: MIGRATIONS_FOLDER }),
      close: () => pool.end(),
    };
  }

  let dataDir: string | undefined;
  if (config.dataDir) {
    // A runtime data folder, not source: keep it out of output file tracing.
    dataDir = path.resolve(/*turbopackIgnore: true*/ process.cwd(), config.dataDir);
    mkdirSync(dataDir, { recursive: true });
  }
  const client = new PGlite(dataDir);
  const db = drizzlePglite({ client, schema });
  return {
    db,
    driver: "pglite",
    migrate: () => migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER }),
    close: () => client.close(),
  };
}

// One connection per server process. Kept on globalThis so that hot reloads
// in `next dev` reuse it instead of opening the PGlite data directory twice.
const globalForDb = globalThis as typeof globalThis & {
  __properlyprDb?: Promise<Database>;
};

/**
 * The app's shared database. Embedded PGlite databases are migrated on first
 * use, so `npm run dev` and the e2e server work without a separate step.
 * Postgres is never migrated implicitly: run `npm run db:migrate`.
 */
export function getDb(): Promise<Database> {
  if (!globalForDb.__properlyprDb) {
    globalForDb.__properlyprDb = (async () => {
      const handle = createDatabase();
      if (handle.driver === "pglite") {
        try {
          await handle.migrate();
        } catch (error) {
          await handle.close().catch(() => {});
          throw error;
        }
      }
      return handle.db;
    })();
    // Don't cache a failed start-up; the next call tries again.
    globalForDb.__properlyprDb.catch(() => {
      globalForDb.__properlyprDb = undefined;
    });
  }
  return globalForDb.__properlyprDb;
}

export { schema };
