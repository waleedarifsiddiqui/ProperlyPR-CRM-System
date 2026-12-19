import NextAuth from "next-auth";
import { io } from "next/cache";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getDb } from "@/db/client";
import type { User } from "@/db/schema";
import { buildAuthConfig } from "./auth-config";
import { ForbiddenError } from "./errors";
import { decideAccess, type UserRole } from "./sign-in-policy";
import { findUserById } from "./users";

/**
 * Sign-in and the approval gate for the whole app.
 *
 * Every later server function that reads or changes data starts with
 * `await requireUser()` (any approved user) or `await requireAdmin()`. Those
 * checks, not the layouts or the proxy, are what protect the data
 * (docs/architecture.md, "Authorization").
 */

export const { handlers, auth, signIn, signOut } = NextAuth(buildAuthConfig());

/** The signed-in user as the app sees it. Read fresh from `users` per request. */
export type CurrentUser = Pick<
  User,
  "id" | "email" | "name" | "image" | "role" | "status" | "canAssignReps"
>;

export interface SessionState {
  hasSession: boolean;
  user: CurrentUser | null;
}

/** Where `/auth/end-session` sends a disabled or removed user after signing them out. */
export const END_SESSION_PATH = "/auth/end-session";

/** Thrown by `requireAdmin()` when an approved rep calls an admin-only function. */
export { ForbiddenError };

/**
 * The session and its user row, read once per request (React `cache`).
 * Reads request cookies, so callers in Server Components must sit inside a
 * `<Suspense>` boundary (Cache Components).
 */
export const getSessionState = cache(async (): Promise<SessionState> => {
  // Decrypting the session uses random values (Web Crypto). With Cache
  // Components and Partial Prefetching, cookies can resolve during a runtime
  // prefetch, where that is not allowed; io() keeps this read at request time.
  // (node_modules/next/dist/docs/app/api-reference/functions/io.md)
  await io();
  const session = await auth();
  const id = session?.user?.id;
  if (!id) return { hasSession: false, user: null };
  const row = await findUserById(await getDb(), id);
  if (!row) return { hasSession: true, user: null };
  const { email, name, image, role, status, canAssignReps } = row;
  return { hasSession: true, user: { id: row.id, email, name, image, role, status, canAssignReps } };
});

/** The current user whatever their status, or null when signed out. */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  return (await getSessionState()).user;
}

async function requireRole(role: UserRole): Promise<CurrentUser> {
  const state = await getSessionState();
  switch (decideAccess(state, role)) {
    case "sign-in":
      return redirect("/sign-in");
    case "end-session":
      return redirect(END_SESSION_PATH);
    case "pending":
      return redirect("/pending");
    case "forbidden":
      throw new ForbiddenError();
    case "allow":
      return state.user!;
  }
}

/**
 * An approved user (admin or rep). Otherwise redirects: signed out →
 * /sign-in, pending → /pending, disabled or removed → signed out with a
 * message on /sign-in. Works in Server Components, Server Actions and Route
 * Handlers (where `redirect` answers with a 307).
 */
export function requireUser(): Promise<CurrentUser> {
  return requireRole("rep");
}

/** An approved admin. Redirects like `requireUser`; throws `ForbiddenError` for a rep. */
export function requireAdmin(): Promise<CurrentUser> {
  return requireRole("admin");
}
