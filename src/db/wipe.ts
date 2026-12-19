/**
 * `npm run db:wipe -- --yes-delete-all-records`: clears the mock data before
 * the real spreadsheet is imported, and keeps the users (see
 * src/db/wipe-data.ts for exactly what it deletes and keeps).
 *
 *   - Without `--yes-delete-all-records` it deletes nothing: it prints what it
 *     would delete and exits with code 1.
 *   - It works on whichever database is configured, like db:migrate: Postgres
 *     when DATABASE_URL is set, otherwise the embedded PGlite database in
 *     .data/dev/ (stop `npm run dev` first; PGlite allows one process per
 *     data folder). The first line it prints says which.
 *   - It runs in one transaction: everything is deleted, or nothing.
 *
 * Command line only: nothing in the app imports it.
 */
import { createDatabase, describeDatabase, resolveDriverConfig } from "./client";
import { loadScriptEnv } from "./load-env";
import { runWipe } from "./wipe-data";

async function main() {
  loadScriptEnv();
  const config = resolveDriverConfig();
  const handle = createDatabase(config);
  try {
    console.log(`Database: ${describeDatabase(config)}`);
    const result = await runWipe({ db: handle.db, args: process.argv.slice(2) });
    if (!result.wiped) process.exitCode = 1;
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
