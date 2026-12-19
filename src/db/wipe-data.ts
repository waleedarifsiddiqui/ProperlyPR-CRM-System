import { sql, type SQL } from "drizzle-orm";
import type { Database } from "./client";

/**
 * `npm run db:wipe` (src/db/wipe.ts): clears the CRM's records for the switch
 * from mock data to the real spreadsheet, and keeps the people.
 *
 * Deleted: organizations (Trash included), leads, their timelines, import
 * batches and review items. Kept: users (accounts, roles, approvals, the
 * "Can assign reps" permission) and the user-management history.
 *
 * Command line only. Nothing in the app imports this; there is no page,
 * Server Action or route that reaches it.
 */

/** The only way to make the wipe delete anything. Exactly this, nothing else. */
export const WIPE_FLAG = "--yes-delete-all-records";

/** The tables the wipe clears, children before parents (the order it deletes in). */
export const WIPED_TABLES = [
  { name: "review_items", label: "Review items" },
  { name: "lead_status_history", label: "Timeline entries (status history)" },
  { name: "leads", label: "Leads" },
  { name: "organizations", label: "Organizations (including Trash)" },
  { name: "import_batches", label: "Import batches" },
] as const;

export type WipedTable = (typeof WIPED_TABLES)[number]["name"];
export type WipeCounts = Record<WipedTable, number>;

/** What the wipe would delete, and the people it keeps. */
export interface WipeSnapshot {
  records: WipeCounts;
  users: number;
}

export interface WipeResult {
  /** False when it refused: nothing was deleted. */
  wiped: boolean;
  /** What was there when it looked (before deleting, when it deleted). */
  before: WipeSnapshot;
  /** Rows deleted per table (only when `wiped`). */
  deleted?: WipeCounts;
}

type Executor = Pick<Database, "execute">;

async function countOf(db: Executor, table: string): Promise<number> {
  const result = await db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`);
  return result.rows[0].n;
}

/** Counts what the wipe would delete and the users it keeps. Reads only. */
export async function countWipeTargets(db: Executor): Promise<WipeSnapshot> {
  const records = {} as WipeCounts;
  for (const { name } of WIPED_TABLES) records[name] = await countOf(db, name);
  return { records, users: await countOf(db, "users") };
}

function describeSnapshot(snapshot: WipeSnapshot): string[] {
  const width = Math.max(...WIPED_TABLES.map((t) => t.label.length));
  return [
    ...WIPED_TABLES.map(({ name, label }) => `  ${label.padEnd(width)}  ${snapshot.records[name]}`),
    `Kept: ${snapshot.users} ${snapshot.users === 1 ? "user" : "users"} (accounts, roles, approvals and permissions) and the user-management history.`,
  ];
}

/**
 * The wipe itself. Without exactly `--yes-delete-all-records` in `args` (and
 * nothing else), it only reports what it would delete and returns
 * `{ wiped: false }`. With it, in one transaction: locks the five tables
 * against writes (a CSV import in progress finishes first), counts and prints
 * what it is about to delete, deletes it, checks the tables are empty and the
 * users untouched, and commits. Any failure rolls everything back.
 */
export async function runWipe({
  db,
  args,
  log = console.log,
}: {
  db: Database;
  args: readonly string[];
  log?: (line: string) => void;
}): Promise<WipeResult> {
  const confirmed = args.length === 1 && args[0] === WIPE_FLAG;
  if (!confirmed) {
    const before = await countWipeTargets(db);
    const unknown = args.filter((a) => a !== WIPE_FLAG);
    if (unknown.length) log(`Unknown ${unknown.length === 1 ? "argument" : "arguments"}: ${unknown.join(" ")}`);
    log("This would delete every record below:");
    for (const line of describeSnapshot(before)) log(line);
    log(`Nothing was deleted. To delete, run it again with ${WIPE_FLAG} and no other arguments.`);
    return { wiped: false, before };
  }

  return db.transaction(async (tx) => {
    // Writers wait until the wipe commits; the counts below are what it deletes.
    const tables: SQL = sql.join(
      WIPED_TABLES.map((t) => sql.identifier(t.name)),
      sql`, `,
    );
    await tx.execute(sql`lock table ${tables} in exclusive mode`);
    const before = await countWipeTargets(tx);
    log("Deleting every record below:");
    for (const line of describeSnapshot(before)) log(line);

    const deleted = {} as WipeCounts;
    for (const { name } of WIPED_TABLES) {
      const result = await tx.execute<{ n: number }>(
        sql`with gone as (delete from ${sql.identifier(name)} returning 1) select count(*)::int as n from gone`,
      );
      deleted[name] = result.rows[0].n;
    }

    const after = await countWipeTargets(tx);
    const left = WIPED_TABLES.filter((t) => after.records[t.name] !== 0);
    if (left.length) throw new Error(`Wipe stopped, nothing deleted: ${left.map((t) => t.name).join(", ")} not empty.`);
    if (after.users !== before.users) throw new Error("Wipe stopped, nothing deleted: the number of users changed.");

    log(`Deleted ${WIPED_TABLES.map((t) => `${deleted[t.name]} ${t.name}`).join(", ")}. Kept ${after.users} users.`);
    return { wiped: true, before, deleted };
  });
}
