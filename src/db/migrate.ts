/**
 * `npm run db:migrate`: applies the migrations in drizzle/ to whichever
 * database is configured (Postgres when DATABASE_URL is set, otherwise the
 * embedded PGlite database in .data/dev/).
 *
 * PGlite allows one process per data directory: stop `npm run dev` before
 * running this against the embedded database. (`npm run dev` also applies
 * pending migrations to PGlite by itself when it first uses the database.)
 */
import { createDatabase, resolveDriverConfig, type DriverConfig } from "./client";
import { loadScriptEnv } from "./load-env";

function describeTarget(config: DriverConfig): string {
  if (config.driver === "pglite") {
    return `PGlite (${config.dataDir ?? "in memory"})`;
  }
  try {
    const url = new URL(config.connectionString);
    return `Postgres (${url.host}${url.pathname})`;
  } catch {
    return "Postgres";
  }
}

async function main() {
  loadScriptEnv();
  const config = resolveDriverConfig();
  const handle = createDatabase(config);
  console.log(`Applying migrations to ${describeTarget(config)} ...`);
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
