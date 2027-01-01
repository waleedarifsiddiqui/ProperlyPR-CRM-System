import { cleanSourceDetail, type LeadSource } from "../lib/lead-source";
import type { Database } from "./client";
import { leads } from "./schema";

/**
 * Lead source (unit 4.3b; done rule docs/done/lead-source.md 1): the one way
 * a lead row is inserted, so every path names where the lead came from. The
 * row type makes `source` required, and ESLint refuses `.insert(leads)`
 * anywhere else in src/ (eslint.config.mjs). The column's default
 * ('unknown') only placed the rows that existed when it was added
 * (migration `0066_lead_source`, with its backfill).
 *
 * Callers and what they pass (src/lib/lead-source.ts lists the values): the
 * CSV import and N8N (src/server/imports.ts, `writePlan`), the Sales Dialer
 * campaign import (src/server/campaign-import.ts), Add organization and
 * "Create lead from this call" (src/server/organizations.ts), the mock data
 * (src/db/seed-data.ts) and the end-to-end fixtures route.
 *
 * Plain database code with relative imports, so the seed script (tsx) can
 * load it without the server's session code.
 */

/** What every new lead says about where it came from. */
export interface LeadSourceColumns {
  source: LeadSource;
  sourceDetail: string | null;
  sourceSetById: string | null;
}

/** A new lead row: the usual insert shape, with its source required. */
export type SourcedLeadInsert = typeof leads.$inferInsert & LeadSourceColumns;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The source columns for a new lead: the detail tidied to one line (at most 200 characters). */
export function leadSourceColumns(source: LeadSource, detail: string | null | undefined, setById: string | null): LeadSourceColumns {
  return { source, sourceDetail: cleanSourceDetail(detail), sourceSetById: setById };
}

/**
 * Inserts lead rows, each with its source. Returns Drizzle's insert builder,
 * so callers chain `.returning()` or `.onConflictDoNothing()` as before.
 */
export function insertLeads(db: Database | Tx, rows: SourcedLeadInsert | SourcedLeadInsert[]) {
  const list = Array.isArray(rows) ? rows : [rows];
  for (const row of list) {
    // The type says so; this catches a cast that got round it.
    if (!row.source) throw new Error("Every new lead needs a source (src/db/lead-insert.ts).");
  }
  // The one place a lead row is inserted (see the file comment).
  // eslint-disable-next-line no-restricted-syntax
  return (db as Database).insert(leads).values(list);
}
