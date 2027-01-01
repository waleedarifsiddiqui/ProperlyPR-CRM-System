import { asc, count, eq, or, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { userEmails, users, type User } from "@/db/schema";
import { decideSignIn, type GoogleClaims, type SignInRefusal } from "./sign-in-policy";

/**
 * User records. The `users` table is the source of truth for role and status;
 * the session cookie only carries the user's id.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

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
 * - Unit 3.31: any of a person's sign-in emails (the primary `users.email` or
 *   an extra one in `user_emails`) finds that person's row, never a new one.
 * - Later sign-ins: refreshes `name` and `image` from Google (since unit 3.31,
 *   only a sign-in with the primary email replaces them; an extra email only
 *   fills in what is missing). Role and status are left alone (admins
 *   manage them), with one exception: an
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
  const existing = await findUserByAnyEmail(db, email);

  let current = existing;
  const isInitialAdmin = initialAdminEmails.has(email);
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

  // Unit 3.31: Google's name and picture come from the primary account; a
  // sign-in with an extra email only fills them in when they are missing, so
  // two Google accounts with different names don't swap the person's name.
  const viaPrimary = current.email === email;
  // An INITIAL_ADMIN_EMAILS address among any of the person's emails counts.
  const promote =
    current.status === "pending" &&
    (isInitialAdmin || (await emailsOfUser(db, current.id)).some((e) => initialAdminEmails.has(e)));
  const [updated] = await db
    .update(users)
    .set({
      name: viaPrimary ? (name ?? current.name) : (current.name ?? name),
      image: viaPrimary ? (image ?? current.image) : (current.image ?? image),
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

/**
 * The user with this email (case-insensitive), or null. Since unit 3.31 the
 * same as `findUserByAnyEmail`: any of a person's sign-in emails finds them.
 */
export async function findUserByEmail(db: Database, email: string): Promise<User | null> {
  return findUserByAnyEmail(db, email);
}

/**
 * Unit 3.31 (docs/done/user-emails.md rules 1 and 2): the person who signs in
 * with this address, whether it is their primary email (`users.email`) or an
 * extra one (`user_emails`). Trimmed and compared in lower case. The one
 * lookup the server uses to match a person by an address from outside: sign-in,
 * JustCall agents, the Sales Dialer campaign assignee on import, Add user.
 * (Checks against the signed-in person, such as Sales Dialer campaigns and
 * the shared-sender grant, read `CurrentUser.emails` instead.) An address
 * belongs to at most one person (migration 0045), so there is never more than
 * one match.
 */
export async function findUserByAnyEmail(db: Database | Tx, email: string | null | undefined): Promise<User | null> {
  const key = (email ?? "").trim().toLowerCase();
  if (!key) return null;
  const [user] = await db
    .select()
    .from(users)
    .where(
      or(
        eq(users.email, key),
        sql`${users.id} = (select ${userEmails.userId} from ${userEmails} where ${userEmails.email} = ${key})`,
      ),
    )
    .limit(1);
  return user ?? null;
}

/** Every sign-in email of this person, lower case: the primary first, then the extra ones A–Z. */
export async function emailsOfUser(db: Database | Tx, userId: string): Promise<string[]> {
  const [primary] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  if (!primary) return [];
  const extra = await db
    .select({ email: userEmails.email })
    .from(userEmails)
    .where(eq(userEmails.userId, userId))
    .orderBy(asc(userEmails.email));
  return [primary.email, ...extra.map((e) => e.email)];
}

/** Whether `email` (trimmed, any case) is one of this person's sign-in emails. */
export async function userHasEmail(db: Database | Tx, userId: string, email: string | null | undefined): Promise<boolean> {
  const key = (email ?? "").trim().toLowerCase();
  if (!key) return false;
  return (await emailsOfUser(db, userId)).includes(key);
}
