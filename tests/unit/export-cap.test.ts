import { beforeAll, describe, expect, it, vi } from "vitest";
import { leads, organizations, users } from "@/db/schema";
import { parseCsv } from "@/lib/csv";
import { EMPTY_QUERY, EXPORT_LIMIT } from "@/lib/lead-query";
import { exportLeadsCsv, listLeads } from "@/server/leads";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Download CSV's 10,000-row cap (unit 1.5): it is kept, but the person is told.
 * Its own database, with 10,001 downloadable leads and one do-not-call lead.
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
  for (let start = 0; start <= ROWS; start += 1000) {
    const count = Math.min(1000, ROWS + 1 - start);
    const orgs = await db()
      .insert(organizations)
      .values(Array.from({ length: count }, (_, i) => ({ name: `Capped ${String(start + i).padStart(5, "0")}` })))
      .returning({ id: organizations.id, name: organizations.name });
    await db()
      .insert(leads)
      .values(
        orgs.map((o) => {
          // One of them is do-not-call: never downloaded, and not counted as a downloadable row.
          const dnc = o.name === "Capped 00000";
          return { organizationId: o.id, status: dnc ? ("do_not_call" as const) : ("new" as const), doNotCall: dnc };
        }),
      );
  }
}, 120_000);

describe("Download CSV cap", () => {
  it("the table knows how many rows the download would hold, before downloading", async () => {
    const page = await listLeads({ ...EMPTY_QUERY });
    expect(page.total).toBe(ROWS + 1);
    expect(page.downloadable).toBe(ROWS);
  });

  it("stops at 10,000 rows and says how many the filter matched", async () => {
    const result = await exportLeadsCsv({ ...EMPTY_QUERY, sort: "organization" });
    expect(result).toMatchObject({ rowCount: EXPORT_LIMIT, matchingRows: ROWS, truncated: true, leftOutDoNotCall: 1 });
    const rows = parseCsv(result.csv);
    expect(rows.length - 1).toBe(EXPORT_LIMIT);
    expect(rows[1][0]).toBe("Capped 00001");
  });

  it("a filter under the cap downloads every row and isn't marked truncated", async () => {
    const result = await exportLeadsCsv({ ...EMPTY_QUERY, q: "Capped 0999" });
    expect(result).toMatchObject({ rowCount: 10, matchingRows: 10, truncated: false });
  });
});
