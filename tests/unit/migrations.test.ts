import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { setupTestDb } from "../helpers/db";

const db = setupTestDb();

describe("migrations on a fresh PGlite database", () => {
  it("records every migration in drizzle/meta/_journal.json as applied", async () => {
    const journal = JSON.parse(
      readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8"),
    ) as { entries: unknown[] };
    const applied = await db().execute(
      sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
    );
    expect(journal.entries.length).toBeGreaterThan(0);
    expect(applied.rows[0]).toEqual({ n: journal.entries.length });
  });

  it("creates the users table with the columns from docs/architecture.md", async () => {
    const result = await db().execute<{ column_name: string }>(sql`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'users'
      order by column_name
    `);
    expect(result.rows.map((r) => r.column_name)).toEqual([
      "approved_at",
      "approved_by",
      "can_assign_reps",
      "created_at",
      "disabled_reason",
      "email",
      "id",
      "image",
      "last_sign_in_at",
      "name",
      "role",
      "status",
      "tasks_seen_at",
      "updated_at",
    ]);
  });

  it("creates the user_events audit table", async () => {
    const result = await db().execute<{ column_name: string }>(sql`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'user_events'
      order by column_name
    `);
    expect(result.rows.map((r) => r.column_name)).toEqual([
      "action",
      "actor_id",
      "created_at",
      "details",
      "id",
      "subject_email",
      "subject_id",
      "updated_at",
    ]);
  });

  it("creates new users as pending reps with ids and timestamps", async () => {
    const [user] = await db()
      .insert(users)
      .values({ email: "new.rep@properlypr.com", name: "New Rep" })
      .returning();
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.role).toBe("rep");
    expect(user.status).toBe("pending");
    expect(user.approvedBy).toBeNull();
    expect(user.createdAt).toBeInstanceOf(Date);
    expect(user.updatedAt).toBeInstanceOf(Date);
  });

  it("records who approved a user", async () => {
    const [admin] = await db()
      .insert(users)
      .values({ email: "admin@properlypr.com", role: "admin", status: "approved" })
      .returning();
    const [rep] = await db().insert(users).values({ email: "rep2@properlypr.com" }).returning();
    const approvedAt = new Date("2026-12-19T15:00:00Z");
    const [approved] = await db()
      .update(users)
      .set({ status: "approved", approvedBy: admin.id, approvedAt })
      .where(eq(users.id, rep.id))
      .returning();
    expect(approved.approvedBy).toBe(admin.id);
    expect(approved.approvedAt?.toISOString()).toBe(approvedAt.toISOString());
    expect(approved.updatedAt.getTime()).toBeGreaterThanOrEqual(rep.updatedAt.getTime());
  });

  it("rejects a duplicate email", async () => {
    await db().insert(users).values({ email: "dupe@properlypr.com" });
    await expect(db().insert(users).values({ email: "dupe@properlypr.com" })).rejects.toThrow();
  });

  it.each([
    ["someone@gmail.com"],
    ["someone@properlypr.com.evil.com"],
    ["someone@notproperlypr.com"],
    ["Someone@ProperlyPR.com"], // emails are stored lowercase
  ])("refuses to store %j as a user email", async (email) => {
    await expect(db().insert(users).values({ email })).rejects.toThrow();
  });

  it("0025 (unit 2.15) removes every per-rep Gmail permission and allows one shared mailbox for hunza.k@properlypr.com only", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0025_shared_sender");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    try {
      // The database as it was before this unit, with two reps who had connected their own Gmail.
      for (const tag of tags.slice(0, tags.indexOf("0025_shared_sender"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email) values
          ('00000000-0000-4000-8000-000000000001', 'rep.one@properlypr.com'),
          ('00000000-0000-4000-8000-000000000002', 'rep.two@properlypr.com');
        insert into gmail_connections (user_id, google_email, google_sub, scope, refresh_token_enc) values
          ('00000000-0000-4000-8000-000000000001', 'rep.one@properlypr.com', 's1', 'x', 'v1.a.b.c'),
          ('00000000-0000-4000-8000-000000000002', 'rep.two@properlypr.com', 's2', 'x', 'v1.a.b.c');
      `);
      await run(client, "0025_shared_sender");
      const tables = await client.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = 'public' and table_name in ('gmail_connections', 'shared_mailbox')`,
      );
      expect(tables.rows.map((r) => r.table_name)).toEqual(["shared_mailbox"]);
      // The reps themselves are untouched.
      expect((await client.query<{ n: number }>(`select count(*)::int as n from users`)).rows[0].n).toBe(2);
      // Only hunza.k@properlypr.com, and only once.
      await expect(
        client.exec(`insert into shared_mailbox (google_email, google_sub, scope, refresh_token_enc) values ('rep.one@properlypr.com', 's', 'x', 'v1')`),
      ).rejects.toThrow();
      await client.exec(`insert into shared_mailbox (google_email, google_sub, scope, refresh_token_enc) values ('hunza.k@properlypr.com', 's', 'x', 'v1')`);
      await expect(
        client.exec(`insert into shared_mailbox (google_email, google_sub, scope, refresh_token_enc) values ('hunza.k@properlypr.com', 's', 'x', 'v1')`),
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  });

  it("rejects a role or status outside the allowed values", async () => {
    await expect(
      db().execute(sql`insert into users (email, role) values ('x1@properlypr.com', 'owner')`),
    ).rejects.toThrow();
    await expect(
      db().execute(sql`insert into users (email, status) values ('x2@properlypr.com', 'active')`),
    ).rejects.toThrow();
  });
});
