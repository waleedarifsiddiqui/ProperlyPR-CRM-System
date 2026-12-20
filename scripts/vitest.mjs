// Starts Vitest from the project's real, correctly-cased directory.
//
// On Windows a shell may start in `c:\ProperlyPR\CRM` (lowercase drive
// letter). Vitest then loads `vitest` twice (once under each spelling of the
// path), and every suite that imports tests/helpers/db.ts dies with "Vitest
// failed to find the runner". `--root` doesn't help. `fs.realpathSync.native`
// returns the path as the file system spells it (`C:\ProperlyPR\CRM`), so
// Vitest is started from there, with the same arguments, and its exit code is
// passed on. No dependencies; `npm test` and `npm run test:watch` use it.

import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const given = process.cwd();
let cwd = given;
try {
  cwd = realpathSync.native(given);
} catch {
  // Keep the directory as given; Vitest reports anything really wrong with it.
}
if (cwd !== given) process.chdir(cwd);

// Vitest's own command-line entry, found from the (now correctly-cased) project.
const require = createRequire(path.join(cwd, "package.json"));
const manifestPath = require.resolve("vitest/package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const binField = typeof manifest.bin === "string" ? manifest.bin : manifest.bin.vitest;
const entry = path.join(path.dirname(manifestPath), binField);

const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { cwd, stdio: "inherit" });
// Ctrl+C reaches Vitest itself (it shares this console), so it can stop
// cleanly in its own time; this process just waits for it to exit. A SIGTERM
// sent to this process alone is passed on.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("error", (error) => {
  console.error("Couldn't start Vitest:", error);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
