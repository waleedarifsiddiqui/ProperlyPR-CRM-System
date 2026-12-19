import { requireUser } from "@/server/auth";

/**
 * Renders its children only for an approved user; otherwise `requireUser`
 * redirects (signed out → /sign-in, pending → /pending, disabled → signed out).
 * Reads the session, so it must sit inside <Suspense>.
 *
 * This is the redirect for people, not the data protection: every server
 * function that returns data calls `requireUser()` / `requireAdmin()` itself.
 */
export async function ApprovedOnly({ children }: { children: React.ReactNode }) {
  await requireUser();
  return children;
}
