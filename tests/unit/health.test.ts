import { afterEach, describe, expect, it, vi } from "vitest";

const getDb = vi.fn();
vi.mock("@/db/client", () => ({ getDb }));

const { isDatabaseReachable } = await import("@/server/health");

describe("isDatabaseReachable", () => {
  afterEach(() => {
    getDb.mockReset();
    vi.restoreAllMocks();
  });

  it("is true when the database answers", async () => {
    getDb.mockResolvedValue({ execute: vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }) });
    await expect(isDatabaseReachable()).resolves.toBe(true);
  });

  it("is false when the database can't be opened", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    getDb.mockRejectedValue(new Error("connection timeout"));
    await expect(isDatabaseReachable()).resolves.toBe(false);
  });

  it("is false when the query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    getDb.mockResolvedValue({ execute: vi.fn().mockRejectedValue(new Error("terminated")) });
    await expect(isDatabaseReachable()).resolves.toBe(false);
  });
});

describe("Postgres connection", () => {
  it("has a connect timeout, so an unreachable host can't hang the health check", async () => {
    const { createDatabase } = await vi.importActual<typeof import("@/db/client")>("@/db/client");
    const handle = createDatabase({
      driver: "pg",
      connectionString: "postgres://u:p@127.0.0.1:1/none",
    });
    const pool = (handle.db as unknown as { $client: { options: { connectionTimeoutMillis?: number } } })
      .$client;
    expect(pool.options.connectionTimeoutMillis).toBeGreaterThan(0);
    await handle.close();
  });
});
