import { and, asc, ilike, ne, or } from "drizzle-orm";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import type { TeamMember } from "@/lib/lead-types";
import { requireUser } from "@/server/auth";
import { displayName } from "./leads";

/**
 * The team, as other signed-in users see it: names and roles for the rep
 * filter, the "Assign rep" menu and the command palette. Disabled users are
 * left out. Managing users is admin user management (roadmap 1.3).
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
        ne(users.status, "disabled"),
        term ? or(ilike(users.name, `%${term}%`), ilike(users.email, `%${term}%`)) : undefined,
      ),
    )
    .orderBy(asc(users.name), asc(users.email))
    .limit(200);
  return rows.map((r) => ({ ...r, name: displayName(r) ?? r.email }));
}
