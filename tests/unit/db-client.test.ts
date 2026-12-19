import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEV_DATA_DIR,
  createDatabase,
  getDb,
  resolveDriverConfig,
} from "@/db/client";

describe("resolveDriverConfig", () => {
  it("uses Postgres through pg when DATABASE_URL is set", () => {
    expect(
      resolveDriverConfig({ DATABASE_URL: "postgres://u:p@db.example:5432/crm" }),
    ).toEqual({ driver: "pg", connectionString: "postgres://u:p@db.example:5432/crm" });
  });

  it("uses Postgres in production when DATABASE_URL is set", () => {
    expect(
      resolveDriverConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://db.example/crm",
      }).driver,
    ).toBe("pg");
  });

  it("uses PGlite persisted in .data/dev when DATABASE_URL is unset in development", () => {
    expect(resolveDriverConfig({ NODE_ENV: "development" })).toEqual({
      driver: "pglite",
      dataDir: DEV_DATA_DIR,
    });
    expect(resolveDriverConfig({})).toEqual({ driver: "pglite", dataDir: ".data/dev" });
  });

  it("treats a blank DATABASE_URL as unset", () => {
    expect(resolveDriverConfig({ DATABASE_URL: "  ", NODE_ENV: "development" }).driver).toBe(
      "pglite",
    );
  });

  it("uses in-memory PGlite under tests", () => {
    expect(resolveDriverConfig({ NODE_ENV: "test" })).toEqual({
      driver: "pglite",
      dataDir: undefined,
    });
    expect(resolveDriverConfig({ VITEST: "true" })).toEqual({
      driver: "pglite",
      dataDir: undefined,
    });
  });

  it("honours PGLITE_DATA_DIR, with memory:// meaning in memory", () => {
    expect(resolveDriverConfig({ PGLITE_DATA_DIR: ".data/e2e" })).toEqual({
      driver: "pglite",
      dataDir: ".data/e2e",
    });
    expect(resolveDriverConfig({ PGLITE_DATA_DIR: "memory://" })).toEqual({
      driver: "pglite",
      dataDir: undefined,
    });
  });

  it("refuses to fall back to an embedded database in production", () => {
    expect(() => resolveDriverConfig({ NODE_ENV: "production" })).toThrow(/DATABASE_URL/);
  });
});

describe("database client", () => {
  // This file runs under Vitest with no DATABASE_URL, like every test file.
  it("picks PGlite when DATABASE_URL is unset", async () => {
    expect(process.env.DATABASE_URL ?? "").toBe("");
    const handle = createDatabase();
    try {
      expect(handle.driver).toBe("pglite");
      const result = await handle.db.execute(sql`select 1 + 1 as two`);
      expect(result.rows[0]).toEqual({ two: 2 });
    } finally {
      await handle.close();
    }
  });

  describe("getDb", () => {
    afterAll(async () => {
      const db = await getDb();
      await (db as unknown as { $client: { close(): Promise<void> } }).$client.close();
    });

    it("returns one shared, already-migrated database", async () => {
      const first = await getDb();
      const second = await getDb();
      expect(second).toBe(first);
      const result = await first.execute(sql`select count(*)::int as n from users`);
      expect(result.rows[0]).toEqual({ n: 0 });
    });
  });
});
