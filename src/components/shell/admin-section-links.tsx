import { getCurrentUser } from "@/server/auth";
import { AdminNavItems } from "./admin-nav-items";

/**
 * Unit 6.3 (done rule platform.md 7, "reps see nothing"): the sidebar's
 * admin-only entries, decided on the server from the session. A rep (or
 * anyone not an approved admin) gets nothing, so the Audit log link is never
 * in their page. Reads the session, so it sits inside `<Suspense>` (Cache
 * Components); the fallback is nothing.
 */
export async function AdminSectionLinks() {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin" || user.status !== "approved") return null;
  return <AdminNavItems />;
}
