import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";

/**
 * Whether the app can reach its database. Public (used by uptime checks and
 * the e2e tests), so it returns no data and needs no session.
 */
export async function isDatabaseReachable(): Promise<boolean> {
  try {
    const db = await getDb();
    await db.execute(sql`select 1`);
    return true;
  } catch (error) {
    console.error("Health check: database unreachable", error);
    return false;
  }
}
