// Runs the Phase 8 rep-workflow walkthroughs (tests/e2e/rep-workflow/) on
// their own: a fresh test server and database with no mock data, one test at
// a time, the server's clock frozen by the tests (playwright.config.ts,
// E2E_REP_WORKFLOW=1). Extra arguments go to Playwright, e.g.
//   node scripts/e2e-rep-workflow.mjs -g "1A"
// No dependencies; works the same in PowerShell, cmd and Git Bash.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.join(process.cwd(), "package.json"));
const cli = require.resolve("@playwright/test/cli");
const child = spawn(process.execPath, [cli, "test", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, E2E_REP_WORKFLOW: "1" },
});
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("error", (error) => {
  console.error("Couldn't start Playwright:", error);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
