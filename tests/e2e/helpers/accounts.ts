/**
 * Test accounts for the e2e server. Kept free of Playwright imports so that
 * playwright.config.ts can read them.
 */

/** In INITIAL_ADMIN_EMAILS on the e2e server, so it signs in as an approved admin. */
export const E2E_ADMIN_EMAIL = "e2e.admin@properlypr.com";

/**
 * A properlypr.com address that is not an initial admin, so it signs up as a
 * pending rep. Unique per test project and run so parallel tests don't share it.
 */
export function pendingEmail(projectName: string): string {
  return `e2e.pending.${projectName}.${Date.now().toString(36)}@properlypr.com`;
}
