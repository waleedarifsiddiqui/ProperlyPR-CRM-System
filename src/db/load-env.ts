import { loadEnvConfig } from "@next/env";

/**
 * Loads .env files for command-line scripts (db:migrate, db:seed) the same way
 * `next dev` does, so the scripts and the app see the same DATABASE_URL.
 * Scripts count as development unless NODE_ENV=production is set.
 */
export function loadScriptEnv(): void {
  loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
}
