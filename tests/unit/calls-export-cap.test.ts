import { beforeAll, describe, expect, it, vi } from "vitest";
import { calls, users } from "@/db/schema";
import { EMPTY_CALL_QUERY } from "@/lib/calls";
import { parseCsv } from "@/lib/csv";
import { EXPORT_LIMIT } from "@/lib/lead-query";
import { exportCallsCsv, listCalls } from "@/server/calls";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Download CSV on Calls (unit 2.3) keeps the Organizations cap: at most 10,000
 * rows, and the person is told how many the filter matched. Its own database,
 * with 10,001 calls.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", () => ({
  requireUser: vi.fn(async () => {
    if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
    return session.user;
  }),
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

const db = setupTestDb();
const ROWS = EXPORT_LIMIT + 1;

beforeAll(async () => {
  session.db = db();
  await db().insert(users).values({ email: "admin@properlypr.com", name: "Admin", role: "admin", status: "approved" });
  session.user = await userByEmail(db(), "admin@properlypr.com");
  const base = Date.UTC(2026, 0, 1);
  for (let start = 0; start < ROWS; start += 1000) {
    const count = Math.min(1000, ROWS - start);
    await db()
      .insert(calls)
      .values(
        Array.from({ length: count }, (_, i) => ({
          source: "justcall" as const,
          justcallCallId: `cap-${start + i}`,
          contactPhone: `2125550${String((start + i) % 1000).padStart(3, "0")}`,
          matchStatus: "unmatched" as const,
          startedAt: new Date(base + (start + i) * 60_000),
        })),
      );
  }
}, 120_000);

describe("Download CSV cap on Calls", () => {
  it("the list counts every call the download would hold", async () => {
    expect((await listCalls(EMPTY_CALL_QUERY)).total).toBe(ROWS);
  });

  it("stops at 10,000 rows, newest first, and says how many the filter matched", async () => {
    const result = await exportCallsCsv(EMPTY_CALL_QUERY);
    expect(result).toMatchObject({ rowCount: EXPORT_LIMIT, matchingRows: ROWS, truncated: true });
    const rows = parseCsv(result.csv);
    expect(rows.length - 1).toBe(EXPORT_LIMIT);
    // The oldest call (cap-0, 1 January 2026 00:00 UTC) is the one left out.
    expect(rows.at(-1)![0]).toBe("2025-12-31");
    expect(rows.at(-1)![1]).toBe("19:01");
  });
});
