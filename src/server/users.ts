import { count, eq } from "drizzle-orm";
import type { Database } from "@/db/client";
import { users, type User } from "@/db/schema";
import { decideSignIn, type GoogleClaims, type SignInRefusal } from "./sign-in-policy";

/**
 * User records. The `users` table is the source of truth for role and status;
 * the session cookie only carries the user's id.
 */

export type FindOrCreateResult =
  | { ok: true; user: User; created: boolean }
  | { ok: false; reason: SignInRefusal };

export interface FindOrCreateOptions {
  /** Lower-cased addresses from INITIAL_ADMIN_EMAILS (see `parseAdminEmails`). */
  initialAdminEmails: ReadonlySet<string>;
  now?: Date;
}

/**
 * Called on every successful Google sign-in.
 *
 * - Refuses (and writes nothing) unless the profile passes `decideSignIn`:
 *   no row is ever created for an account outside the properlypr.com Google
 *   Workspace.
 * - First sign-in: creates the user. Addresses in INITIAL_ADMIN_EMAILS become
 *   approved admins; everyone else is a pending rep waiting for approval.
 * - Every accepted sign-in records `lastSignInAt` (shown on Settings → Users).
 *   A user an admin added ahead of time (pre-approved, unit 1.3) is found
 *   here and gets straight in.
 * - Later sign-ins: refreshes `name` and `image` from Google. Role and status
 *   are left alone (admins manage them), with one exception: an
 *   INITIAL_ADMIN_EMAILS address still `pending` (e.g. it signed in before the
 *   variable was set) is approved as an admin. A disabled user stays disabled.
 */
export async function findOrCreateUserFromGoogle(
  db: Database,
  profile: GoogleClaims | null | undefined,
  { initialAdminEmails, now = new Date() }: FindOrCreateOptions,
): Promise<FindOrCreateResult> {
  const decision = decideSignIn(profile);
  if (!decision.ok) return { ok: false, reason: decision.reason };

  const { email } = decision;
  const name = typeof profile?.name === "string" && profile.name.trim() ? profile.name.trim() : null;
  const image = typeof profile?.picture === "string" && /^https:\/\//i.test(profile.picture)
    ? profile.picture
    : null;
  const isInitialAdmin = initialAdminEmails.has(email);

  const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);

  let current = existing;
  if (!current) {
    const [created] = await db
      .insert(users)
      .values({
        email,
        name,
        image,
        role: isInitialAdmin ? "admin" : "rep",
        status: isInitialAdmin ? "approved" : "pending",
        approvedAt: isInitialAdmin ? now : null,
        lastSignInAt: now,
      })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (created) return { ok: true, user: created, created: true };
    // Two first sign-ins raced and the other one created the row: treat this
    // one as a repeat sign-in.
    [current] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  }

  const promote = isInitialAdmin && current.status === "pending";
  const [updated] = await db
    .update(users)
    .set({
      name: name ?? current.name,
      image: image ?? current.image,
      updatedAt: now,
      // A disabled user is refused at sign-in, so that attempt isn't a sign-in.
      ...(current.status === "disabled" ? {} : { lastSignInAt: now }),
      ...(promote ? { role: "admin" as const, status: "approved" as const, approvedAt: now } : {}),
    })
    .where(eq(users.id, current.id))
    .returning();
  return { ok: true, user: updated, created: false };
}

/** The user with this id, or null. */
export async function findUserById(db: Database, id: string): Promise<User | null> {
  // Session ids are uuids; anything else cannot match and would make Postgres throw.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return user ?? null;
}

/** How many people are waiting for an admin to approve them. */
export async function countPendingUsers(db: Database): Promise<number> {
  const [row] = await db.select({ n: count() }).from(users).where(eq(users.status, "pending"));
  return row?.n ?? 0;
}

/** The user with this email (case-insensitive), or null. */
export async function findUserByEmail(db: Database, email: string): Promise<User | null> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()))
    .limit(1);
  return user ?? null;
}
