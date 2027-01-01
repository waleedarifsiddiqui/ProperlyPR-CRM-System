import { defineConfig, devices } from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  E2E_ANTHROPIC_API_BASE_URL,
  E2E_ANTHROPIC_API_KEY,
  E2E_GOOGLE_API_BASE_URL,
  E2E_GOOGLE_CLIENT_ID,
  E2E_GOOGLE_CLIENT_SECRET,
  E2E_INSTANTLY_API_BASE_URL,
  E2E_INSTANTLY_API_KEY,
  E2E_JUSTCALL_API_BASE_URL,
  E2E_JUSTCALL_API_KEY,
  E2E_JUSTCALL_API_SECRET,
  E2E_JUSTCALL_APP_CALL_URL,
  E2E_JUSTCALL_DIALER_URL,
  E2E_JUSTCALL_SECRET,
  E2E_JUSTCALL_WEBHOOK_URL,
} from "./tests/e2e/helpers/accounts";

/** Signs the test server's session cookies. Test-only; not a real secret. */
const E2E_AUTH_SECRET = "e2e-only-secret-not-used-anywhere-else-0123456789";

const PORT = 3100;
const baseURL = `http://localhost:${PORT}`;

/**
 * Phase 8 (done rules docs/done/rep-workflow-fixes.md): the rep-workflow
 * walkthroughs (tests/e2e/rep-workflow/) check team-wide counts exactly and
 * freeze the server's clock (POST /api/test/clock), so they run alone, on a
 * fresh database with no mock data, one test at a time:
 * `E2E_REP_WORKFLOW=1 npx playwright test` (or `node scripts/e2e-rep-workflow.mjs`).
 * Without it they are left out of the usual run.
 */
const REP_WORKFLOW = process.env.E2E_REP_WORKFLOW === "1";
const REP_WORKFLOW_DIR = /[\\/]rep-workflow[\\/]/;

const usualProjects = [
  // Loads the mock data (src/db/seed-data.ts) into the test server's
  // in-memory database through the test-only POST /api/test/seed.
  { name: "seed", testMatch: /seed\.setup\.ts$/ },
  // Unit 2.15: every email goes from one shared mailbox (hunza.k@properlypr.com), which is
  // state the whole server shares. This project connects it before any test that sends
  // (and checks the not-connected state first); "mailbox-off" disconnects it and checks
  // that everyone notices, only after every phone and desktop test has finished.
  {
    name: "mailbox",
    testMatch: /shared-mailbox\.setup\.ts$/,
    dependencies: ["seed"],
    teardown: "mailbox-off",
  },
  { name: "mailbox-off", testMatch: /shared-mailbox\.teardown\.ts$/ },
  // Unit 5.2: every email is signed "ProperlyPR" with one company phone, also state the
  // whole server shares. This project sets it (tests/e2e/helpers/company-phone.ts) before
  // any phone or desktop test runs; no test changes it after.
  { name: "company", testMatch: /company-phone\.setup\.ts$/, dependencies: ["seed"] },
  {
    name: "phone",
    use: { ...devices["Pixel 7"] },
    testIgnore: REP_WORKFLOW_DIR,
    dependencies: ["mailbox", "company"],
  },
  {
    name: "desktop",
    use: { ...devices["Desktop Chrome"], viewport: { width: 1366, height: 900 } },
    testIgnore: REP_WORKFLOW_DIR,
    dependencies: ["mailbox", "company"],
  },
];

const repWorkflowProjects = [
  {
    name: "rep-workflow",
    testMatch: /[\\/]rep-workflow[\\/][^\\/]+\.spec\.ts$/,
    fullyParallel: false,
    // A typical laptop (the assignment's 1366 × 768).
    use: { ...devices["Desktop Chrome"], viewport: { width: 1366, height: 768 } },
  },
];

/**
 * End-to-end tests (`npm run test:e2e`). Playwright starts its own Next.js
 * dev server on port 3100 with a fresh in-memory database, building into
 * .next-e2e so it doesn't collide with `npm run dev` on port 3000.
 *
 * Every flow runs on a phone viewport and a desktop viewport (done rule 3,
 * "Works on mobile").
 *
 * Sign-in uses the test-only stub (E2E_AUTH_STUB=1, see
 * src/server/auth-config.ts) instead of Google; tests/e2e/helpers/auth.ts
 * signs in through it.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The dev server compiles each route on first visit; keep load modest.
  workers: process.env.CI ? 1 : 2,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  // Phase 8: the rep-workflow walkthroughs alone (E2E_REP_WORKFLOW=1), else the usual projects.
  projects: REP_WORKFLOW ? repWorkflowProjects : usualProjects,
  ...(REP_WORKFLOW ? { workers: 1, fullyParallel: false } : {}),
  webServer: {
    command: `npx next dev --port ${PORT}`,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      NEXT_DIST_DIR: ".next-e2e",
      // Fresh database every run; never the dev database or Postgres.
      PGLITE_DATA_DIR: "memory://",
      DATABASE_URL: "",
      NEXT_TELEMETRY_DISABLED: "1",
      // Sign-in for tests (never the user's .env values; these win over .env):
      // the test-only stub replaces Google, with its own secret and admin list.
      E2E_AUTH_STUB: "1",
      // Test-only routes (/api/test/seed, /api/test/fixtures); ignored by
      // production builds (src/server/test-routes.ts).
      E2E_TEST_ROUTES: "1",
      AUTH_SECRET: E2E_AUTH_SECRET,
      INITIAL_ADMIN_EMAILS: E2E_ADMIN_EMAIL,
      // The JustCall webhook (unit 2.1): tests sign deliveries with these.
      JUSTCALL_WEBHOOK_SECRET: E2E_JUSTCALL_SECRET,
      JUSTCALL_WEBHOOK_URL: E2E_JUSTCALL_WEBHOOK_URL,
      // Export to JustCall (unit 2.4): test-only credentials, and JustCall's
      // API replaced by the fake at /api/test/justcall (src/server/justcall-api.ts
      // honours the base URL only where the test routes are on). These win
      // over the developer's .env, so the e2e run never calls the real API.
      JUSTCALL_API_KEY: E2E_JUSTCALL_API_KEY,
      JUSTCALL_API_SECRET: E2E_JUSTCALL_API_SECRET,
      JUSTCALL_API_BASE_URL: E2E_JUSTCALL_API_BASE_URL,
      // Click-to-call (unit 2.6): JustCall's web dialer and app link replaced
      // by the same fake (src/server/click-to-call.ts honours these only where
      // the test routes are on), so a test can see what a browser opened.
      JUSTCALL_DIALER_URL: E2E_JUSTCALL_DIALER_URL,
      JUSTCALL_APP_CALL_URL: E2E_JUSTCALL_APP_CALL_URL,
      // Instantly (unit 2.7): a test-only key, and Instantly's API replaced by
      // the fake at /api/test/instantly (src/server/instantly-api.ts honours
      // the base URL only where the test routes are on). These win over the
      // developer's .env, so the e2e run never calls the real API.
      INSTANTLY_API_KEY: E2E_INSTANTLY_API_KEY,
      INSTANTLY_API_BASE_URL: E2E_INSTANTLY_API_BASE_URL,
      // Email from the CRM (unit 2.10): a test-only OAuth client, and Google's
      // consent screen, token endpoint and Gmail API replaced by the fake at
      // /api/test/google (src/server/google-api.ts honours the base URL only
      // where the test routes are on). These win over the developer's .env,
      // so the e2e run never reaches Google.
      GOOGLE_CLIENT_ID: E2E_GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: E2E_GOOGLE_CLIENT_SECRET,
      GOOGLE_API_BASE_URL: E2E_GOOGLE_API_BASE_URL,
      // Scheduled jobs (unit 5.4): no timer in the e2e server, so a test
      // decides when the inbox is read (POST /api/test/jobs, or Run now).
      DISABLE_SCHEDULED_JOBS: "1",
      // The AI email draft (unit 3.7b): a stand-in key, and the Claude API
      // replaced by the fake at /api/test/anthropic (src/server/ai-draft.ts
      // honours the base URL only where the test routes are on). These win
      // over the developer's .env, so the e2e run never reaches Anthropic.
      ANTHROPIC_API_KEY: E2E_ANTHROPIC_API_KEY,
      ANTHROPIC_API_BASE_URL: E2E_ANTHROPIC_API_BASE_URL,
    },
  },
});
