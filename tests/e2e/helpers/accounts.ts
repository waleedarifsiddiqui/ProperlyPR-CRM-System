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
 * Export to JustCall (unit 2.4) on the e2e server: a test-only key and secret,
 * and JustCall's API replaced by the fake at /api/test/justcall (never the
 * real api.justcall.io, whatever the developer's .env holds).
 */
export const E2E_JUSTCALL_API_KEY = "e2e-justcall-api-key";
export const E2E_JUSTCALL_API_SECRET = "e2e-justcall-api-secret";
export const E2E_JUSTCALL_API_BASE_URL = "http://localhost:3100/api/test/justcall";

/**
 * Click-to-call (unit 2.6) on the e2e server: JustCall's web dialer and the
 * JustCall app link replaced by the fake, which records what a browser opened.
 */
export const E2E_JUSTCALL_DIALER_URL = "http://localhost:3100/api/test/justcall/dialer";
export const E2E_JUSTCALL_APP_CALL_URL = "http://localhost:3100/api/test/justcall/app/call";

/**
 * Instantly (unit 2.7) on the e2e server: a test-only key, and Instantly's API
 * replaced by the fake at /api/test/instantly (never the real
 * api.instantly.ai, whatever the developer's .env holds).
 */
export const E2E_INSTANTLY_API_KEY = "e2e-instantly-api-key";
export const E2E_INSTANTLY_API_BASE_URL = "http://localhost:3100/api/test/instantly";

/**
 * Email from the CRM (unit 2.10) on the e2e server: a test-only OAuth client,
 * and Google (consent, tokens, Gmail send) replaced by the fake at
 * /api/test/google (never accounts.google.com or gmail.googleapis.com,
 * whatever the developer's .env holds). Sign-in in the e2e run is the test
 * stub, so these never reach Google's sign-in either.
 */
export const E2E_GOOGLE_CLIENT_ID = "e2e-google-client-id.apps.googleusercontent.com";
export const E2E_GOOGLE_CLIENT_SECRET = "e2e-google-client-secret";
export const E2E_GOOGLE_API_BASE_URL = "http://localhost:3100/api/test/google";

/**
 * The AI email draft (unit 3.7b) on the e2e server: a stand-in for
 * ANTHROPIC_API_KEY (not a key: the fake only checks it is sent), and the
 * Claude API replaced by the fake at /api/test/anthropic (never the real
 * api.anthropic.com, whatever the developer's .env holds).
 */
export const E2E_ANTHROPIC_API_KEY = "e2e-anthropic-stand-in-not-a-key";
export const E2E_ANTHROPIC_API_BASE_URL = "http://localhost:3100/api/test/anthropic";

/**
 * A properlypr.com address that is not an initial admin, so it signs up as a
 * pending rep. Unique per test project and run so parallel tests don't share it.
 */
export function pendingEmail(projectName: string): string {
  return `e2e.pending.${projectName}.${Date.now().toString(36)}@properlypr.com`;
}
