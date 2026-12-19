/**
 * `npm run db:migrate`: applies the migrations in drizzle/ to whichever
 * database is configured (Postgres when DATABASE_URL is set, otherwise the
 * embedded PGlite database in .data/dev/).
 *
 * PGlite allows one process per data directory: stop `npm run dev` before
 * running this against the embedded database. (`npm run dev` also applies
 * pending migrations to PGlite by itself when it first uses the database.)
 */
import { createDatabase, describeDatabase, resolveDriverConfig } from "./client";
import { loadScriptEnv } from "./load-env";

async function main() {
  loadScriptEnv();
  const config = resolveDriverConfig();
  const handle = createDatabase(config);
  console.log(`Applying migrations to ${describeDatabase(config)} ...`);
  try {
    await handle.migrate();
    console.log("Migrations are up to date.");
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
