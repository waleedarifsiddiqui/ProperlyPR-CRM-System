import { eq } from "drizzle-orm";
import type { Database } from "@/db/client";
import { users } from "@/db/schema";
import type { CurrentUser } from "@/server/auth";

/**
 * Shared state for server-function tests. Each test file mocks
 * `@/server/auth` (requireUser) and `@/db/client` (getDb) to read from here:
 *
 *   const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);
 *   vi.mock("@/server/auth", () => mockAuthModule(session));   // see leads.test.ts
 *
 * `requireUser()` throws like the real one's redirect when nobody is signed in.
 */
export interface TestSession {
  user: CurrentUser | null;
  db: Database | null;
}

export async function userByEmail(db: Database, email: string): Promise<CurrentUser> {
  const [row] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!row) throw new Error(`No user ${email}`);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    image: row.image,
    role: row.role,
    status: row.status,
    canAssignReps: row.canAssignReps,
  };
}
