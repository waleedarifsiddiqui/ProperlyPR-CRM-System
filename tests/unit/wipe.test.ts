import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { asc, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase, describeDatabase, resolveDriverConfig } from "@/db/client";
import { userEvents, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import { countWipeTargets, runWipe, WIPE_FLAG, WIPED_TABLES } from "@/db/wipe-data";
import { setupTestDb } from "../helpers/db";

/**
 * `npm run db:wipe` (unit 1.8): clears the mock organizations, leads,
 * timelines, import batches and review items before the real spreadsheet is
 * imported, and keeps every user exactly as they were. It refuses unless
 * given exactly --yes-delete-all-records.
 */

const db = setupTestDb();
const NOW = new Date("2026-12-19T15:00:00Z");

async function snapshotUsers() {
  return {
    users: await db().select().from(users).orderBy(asc(users.email)),
    events: await db().select().from(userEvents).orderBy(asc(userEvents.id)),
  };
}

function capture() {
  const lines: string[] = [];
  return { lines, log: (line: string) => lines.push(line) };
}

describe("db:wipe", () => {
  beforeEach(async () => {
    // Mock data, plus a user who isn't in the seed, with a permission and a history.
    await seedDatabase(db(), { now: NOW, env: { NODE_ENV: "test" } });
    await db()
      .insert(users)
      .values({ email: "sam.lee@properlypr.com", name: "Sam Lee", role: "rep", status: "approved", canAssignReps: true, approvedAt: NOW })
      .onConflictDoNothing({ target: users.email });
    const [sam] = await db().select().from(users).where(sql`${users.email} = 'sam.lee@properlypr.com'`);
    await db().insert(userEvents).values({ actorId: sam.id, subjectId: sam.id, subjectEmail: sam.email, action: "permission_changed" });
  });

  it("refuses without the flag: prints what it would delete and deletes nothing", async () => {
    const before = await countWipeTargets(db());
    expect(before.records.organizations).toBe(62);
    const usersBefore = await snapshotUsers();

    for (const args of [[], ["--yes"], ["--yes-delete-all-records=true"], ["yes-delete-all-records"], ["--YES-DELETE-ALL-RECORDS"], [WIPE_FLAG, "--extra"]]) {
      const out = capture();
      const result = await runWipe({ db: db(), args, log: out.log });
      expect(result.wiped, `args: ${args.join(" ")}`).toBe(false);
      expect(result.deleted).toBeUndefined();
      expect(result.before).toEqual(before);
      expect(out.lines.join("\n")).toContain("Nothing was deleted");
      expect(out.lines.join("\n")).toContain(WIPE_FLAG);
      // Counts per table, so the admin sees what the flag would do.
      expect(out.lines.join("\n")).toMatch(/Organizations \(including Trash\)\s+62/);
    }

    expect(await countWipeTargets(db())).toEqual(before);
    expect(await snapshotUsers()).toEqual(usersBefore);
  });

  it("with the flag: prints the counts, then empties organizations, leads, history, batches and review items, and keeps users untouched", async () => {
    const before = await countWipeTargets(db());
    for (const { name } of WIPED_TABLES) expect(before.records[name], name).toBeGreaterThan(0);
    const usersBefore = await snapshotUsers();
    expect(usersBefore.users.length).toBeGreaterThanOrEqual(6);

    const out = capture();
    const result = await runWipe({ db: db(), args: [WIPE_FLAG], log: out.log });

    expect(result.wiped).toBe(true);
    expect(result.before).toEqual(before);
    expect(result.deleted).toEqual(before.records);
    // The counts come first, then the deleting.
    const text = out.lines.join("\n");
    expect(text.indexOf("Deleting every record below:")).toBeLessThan(text.indexOf("Deleted "));
    for (const { label, name } of WIPED_TABLES) expect(text).toMatch(new RegExp(`${label.replace(/[()]/g, "\\$&")}\\s+${before.records[name]}`));

    const after = await countWipeTargets(db());
    for (const { name } of WIPED_TABLES) expect(after.records[name], name).toBe(0);
    // Accounts, roles, approvals, permissions and the user-management history: unchanged.
    expect(await snapshotUsers()).toEqual(usersBefore);
  });

  it("leaves a database the real import starts cleanly from, and does nothing on an empty one", async () => {
    await runWipe({ db: db(), args: [WIPE_FLAG], log: () => {} });
    const again = await runWipe({ db: db(), args: [WIPE_FLAG], log: () => {} });
    expect(again.wiped).toBe(true);
    expect(Object.values(again.deleted!)).toEqual([0, 0, 0, 0, 0]);
  });

  it("is all or nothing: a failure part-way rolls every table back", async () => {
    const before = await countWipeTargets(db());
    // A trigger that refuses to delete organizations: the deletes before it
    // (review items, history, leads) must be undone too.
    await db().execute(sql`
      create or replace function refuse_wipe() returns trigger language plpgsql as $$
      begin raise exception 'refused for the test'; end $$`);
    await db().execute(sql`create trigger refuse_wipe before delete on organizations for each statement execute function refuse_wipe()`);
    try {
      const failure = await runWipe({ db: db(), args: [WIPE_FLAG], log: () => {} }).then(
        () => null,
        (error: Error) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error & { cause?: unknown }).cause ?? failure)).toMatch(/refused for the test/);
      expect(await countWipeTargets(db())).toEqual(before);
    } finally {
      await db().execute(sql`drop trigger refuse_wipe on organizations`);
      await db().execute(sql`drop function refuse_wipe()`);
    }
  });
});

describe("db:wipe command line", () => {
  it("uses the app's database choice: Postgres with DATABASE_URL, PGlite without, and never prints a password", () => {
    const pg = resolveDriverConfig({ DATABASE_URL: "postgres://crm:secret@db.example.net:5432/railway" });
    expect(pg.driver).toBe("pg");
    expect(describeDatabase(pg)).toBe("Postgres (db.example.net:5432/railway)");
    const lite = resolveDriverConfig({ NODE_ENV: "development" });
    expect(describeDatabase(lite)).toBe("PGlite (.data/dev)");
    // createDatabase builds the pg pool without connecting.
    const handle = createDatabase(pg);
    expect(handle.driver).toBe("pg");
    return handle.close();
  });

  it("is registered as npm run db:wipe and reachable from nowhere in the app", () => {
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["db:wipe"]).toBe("tsx src/db/wipe.ts");
    // No page, Server Action or route imports it.
    const appFiles = listFiles(path.join(process.cwd(), "src", "app")).concat(
      listFiles(path.join(process.cwd(), "src", "server")),
      listFiles(path.join(process.cwd(), "src", "components")),
      listFiles(path.join(process.cwd(), "src", "lib")),
    );
    expect(appFiles.length).toBeGreaterThan(20);
    for (const file of appFiles) expect(readFileSync(file, "utf8"), file).not.toMatch(/db\/wipe|wipe-data/);
  });
});

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(path.join(dir, entry.name)) : /\.(ts|tsx)$/.test(entry.name) ? [path.join(dir, entry.name)] : [],
  );
}
