import { defineConfig } from "drizzle-kit";

// Used by `npm run db:generate` only. Generating a migration compares the
// schema with the previous snapshots in drizzle/ and needs no database.
// Migrations are applied by `npm run db:migrate` (src/db/migrate.ts), which
// works for both Postgres and the embedded PGlite database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
