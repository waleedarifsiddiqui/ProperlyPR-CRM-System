/**
 * Test accounts for the e2e server. Kept free of Playwright imports so that
 * playwright.config.ts can read them.
 */

/** In INITIAL_ADMIN_EMAILS on the e2e server, so it signs in as an approved admin. */
export const E2E_ADMIN_EMAIL = "e2e.admin@properlypr.com";

/** The e2e server's JustCall webhook secret and URL (test-only; not real values). */
export const E2E_JUSTCALL_SECRET = "e2e-justcall-secret-not-used-anywhere-else";
export const E2E_JUSTCALL_WEBHOOK_URL = "http://localhost:3100/api/justcall/webhook";

/**
 * A properlypr.com address that is not an initial admin, so it signs up as a
 * pending rep. Unique per test project and run so parallel tests don't share it.
 */
export function pendingEmail(projectName: string): string {
  return `e2e.pending.${projectName}.${Date.now().toString(36)}@properlypr.com`;
}
