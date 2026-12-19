/**
 * `npm run db:seed`: loads mock data for local development (see
 * src/db/seed-data.ts for what it creates). Safe to run more than once: it
 * only adds what is missing.
 *
 * PGlite allows one process per data folder: stop `npm run dev` first when
 * seeding the embedded database in .data/dev/.
 *
 * Refuses to run against production.
 */
import { createDatabase, resolveDriverConfig } from "./client";
import { loadScriptEnv } from "./load-env";
import { seedDatabase } from "./seed-data";

async function main() {
  loadScriptEnv();
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to seed mock data with NODE_ENV=production.");
  }
  const handle = createDatabase(resolveDriverConfig());
  try {
    await handle.migrate();
    const summary = await seedDatabase(handle.db);
    console.log(
      `Seeded: ${summary.organizations} organizations (${summary.inTrash} in Trash), ${summary.leads} leads, ` +
        `${summary.history} timeline entries, ${summary.users} approved users.`,
    );
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
