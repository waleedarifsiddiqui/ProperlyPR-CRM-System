import { and, asc, eq, ilike, or, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { userEmails, users } from "@/db/schema";
import type { TeamMember } from "@/lib/lead-types";
import { requireUser } from "@/server/auth";
import { displayName } from "./leads";

/**
 * The team, as other signed-in users see it: names and roles for the rep
 * filter, the "Assign rep" menu and the command palette. Only approved users
 * are listed: people still waiting for approval can't sign in or be given
 * leads, and disabled ones have left (unit 1.5; 1.3 noted pending people
 * showed up in the rep filter). Managing users is Settings → Users (1.3).
 */
export async function listTeam(search?: string): Promise<TeamMember[]> {
  await requireUser();
  const db = await getDb();
  const term = search?.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status })
    .from(users)
    .where(
      and(
        eq(users.status, "approved"),
        term
          ? or(
              ilike(users.name, `%${term}%`),
              ilike(users.email, `%${term}%`),
              // Unit 3.31: an extra sign-in email finds the person too.
              sql`exists (select 1 from ${userEmails} where ${userEmails.userId} = ${users.id} and ${userEmails.email} ilike ${`%${term}%`})`,
            )
          : undefined,
      ),
    )
    .orderBy(asc(users.name), asc(users.email))
    .limit(200);
  return rows.map((r) => ({ ...r, name: displayName(r) ?? r.email }));
}
