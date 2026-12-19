import { afterAll, beforeAll } from "vitest";
import {
  createDatabase,
  type Database,
  type DatabaseHandle,
} from "@/db/client";

/**
 * A fresh in-memory PGlite database with every migration in drizzle/ applied.
 * Close it when done.
 */
export async function createTestDb(): Promise<DatabaseHandle> {
  const handle = createDatabase({ driver: "pglite", dataDir: undefined });
  try {
    await handle.migrate();
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

/**
 * Gives the calling test file its own fresh, migrated in-memory database.
 * Call once at the top level of a test file; use the returned function inside
 * tests to get the database.
 *
 *   const db = setupTestDb();
 *   it("...", async () => { await db().insert(users).values(...) });
 */
export function setupTestDb(): () => Database {
  let handle: DatabaseHandle | undefined;

  beforeAll(async () => {
    handle = await createTestDb();
  });

  afterAll(async () => {
    await handle?.close();
    handle = undefined;
  });

  return () => {
    if (!handle) {
      throw new Error("setupTestDb(): the database is only available inside tests and hooks.");
    }
    return handle.db;
  };
}
