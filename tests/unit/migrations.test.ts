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

  it("0026 (unit 2.16) applies on a database with 2.12's removals: Sales Dialer rows, the new target and timeline kinds", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0026_sales_dialer");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    try {
      for (const tag of tags.slice(0, tags.indexOf("0026_sales_dialer"))) await run(client, tag);
      // A lead with a JustCall removal already done (2.12), as on staging before this unit.
      await client.exec(`
        insert into organizations (id, name) values ('00000000-0000-4000-8000-0000000000a1', 'Before 2.16');
        insert into leads (id, organization_id, phone) values ('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', '6095550101');
        insert into outreach_removals (lead_id, target, reason, status) values ('00000000-0000-4000-8000-0000000000b1', 'justcall', 'do_not_call', 'done');
      `);
      await run(client, "0026_sales_dialer");
      // The old row stays; the new target is allowed; anything else still isn't.
      expect((await client.query<{ n: number }>(`select count(*)::int as n from outreach_removals`)).rows[0].n).toBe(1);
      await client.exec(
        `insert into outreach_removals (lead_id, target, reason) values ('00000000-0000-4000-8000-0000000000b1', 'sales_dialer', 'trashed')`,
      );
      await expect(
        client.exec(`insert into outreach_removals (lead_id, target, reason, status) values ('00000000-0000-4000-8000-0000000000b1', 'sms', 'trashed', 'done')`),
      ).rejects.toThrow();
      // One open row per lead, campaign and number; a closed one doesn't count; another number may be open too.
      const row = (closed: boolean, phone = "+16095550101") =>
        `insert into lead_dialer_campaigns (lead_id, campaign_id, campaign_name, phone${closed ? ", removed_at" : ""})
         values ('00000000-0000-4000-8000-0000000000b1', '3458521', 'Spring calls', '${phone}'${closed ? ", now()" : ""})`;
      await client.exec(row(true));
      await client.exec(row(false));
      await expect(client.exec(row(false))).rejects.toThrow();
      await client.exec(row(false, "+16095550102"));
      // The timeline kinds exist.
      await client.exec(`
        insert into lead_status_history (lead_id, kind, to_status, note) values
          ('00000000-0000-4000-8000-0000000000b1', 'dialer_campaign_added', 'new', 'Added to Sales Dialer campaign “Spring calls”'),
          ('00000000-0000-4000-8000-0000000000b1', 'dialer_campaign_removed', 'new', 'Removed from Sales Dialer campaign “Spring calls”: moved to Trash.');
      `);
      // A lead deleted for good takes its rows with it.
      await client.exec(`delete from outreach_removals; delete from lead_status_history; delete from leads`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from lead_dialer_campaigns`)).rows[0].n).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("0027 (unit 5.4) applies on a database with 2.16's rows: received emails, the poll's place, scheduled jobs, the new kinds", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0027_email_replies");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    try {
      for (const tag of tags.slice(0, tags.indexOf("0027_email_replies"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('00000000-0000-4000-8000-0000000000c1', 'rep27@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('00000000-0000-4000-8000-0000000000a2', 'Before 5.4');
        insert into leads (id, organization_id, working_email, assigned_rep_id) values ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a2', 'maria@example.org', '00000000-0000-4000-8000-0000000000c1');
        insert into notifications (user_id, kind, lead_id) values ('00000000-0000-4000-8000-0000000000c1', 'lead_assigned', '00000000-0000-4000-8000-0000000000b2');
      `);
      await run(client, "0027_email_replies");
      // The old notification stays; the new kinds are allowed; anything else still isn't.
      await client.exec(`
        insert into notifications (user_id, kind, lead_id, actor_label) values ('00000000-0000-4000-8000-0000000000c1', 'email_reply', '00000000-0000-4000-8000-0000000000b2', 'Maria');
        insert into lead_status_history (id, lead_id, kind, to_status, source, note) values
          ('00000000-0000-4000-8000-0000000000d2', '00000000-0000-4000-8000-0000000000b2', 'email_received', 'new', 'mailbox', 'Hello');
        insert into review_items (reason, details) values ('email_unmatched', '{}');
      `);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from notifications`)).rows[0].n).toBe(2);
      await expect(
        client.exec(`insert into notifications (user_id, kind) values ('00000000-0000-4000-8000-0000000000c1', 'sms')`),
      ).rejects.toThrow();
      // One row per Gmail message; a known way of matching only.
      const email = (id: string, matched = "'thread'") =>
        `insert into received_emails (gmail_message_id, gmail_thread_id, lead_id, history_id, from_email, received_at, matched_by)
         values ('${id}', 't1', '00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000d2', 'maria@example.org', now(), ${matched})`;
      await client.exec(email("m1"));
      await expect(client.exec(email("m1"))).rejects.toThrow();
      await expect(client.exec(email("m2", "'guess'"))).rejects.toThrow();
      // The poll's place: one row only.
      await client.exec(`insert into mailbox_sync (id, history_id) values ('shared', '123')`);
      await expect(client.exec(`insert into mailbox_sync (id) values ('other')`)).rejects.toThrow();
      await client.exec(`insert into scheduled_jobs (name) values ('mailbox.poll')`);
      // A message the poll couldn't store: one row per Gmail id, a count that can't go negative, the set-aside item.
      await client.exec(`insert into review_items (id, reason, details) values ('00000000-0000-4000-8000-0000000000e2', 'email_set_aside', '{}')`);
      await client.exec(
        `insert into mailbox_failures (gmail_message_id, failures, last_error, review_item_id, set_aside_at) values ('m9', 3, 'x', '00000000-0000-4000-8000-0000000000e2', now())`,
      );
      await expect(client.exec(`insert into mailbox_failures (gmail_message_id) values ('m9')`)).rejects.toThrow();
      await expect(client.exec(`insert into mailbox_failures (gmail_message_id, failures) values ('m10', -1)`)).rejects.toThrow();
      // Resolving (deleting) the Review item keeps the row: the message stays set aside.
      await client.exec(`delete from review_items where id = '00000000-0000-4000-8000-0000000000e2'`);
      expect((await client.query<{ r: string | null }>(`select review_item_id as r from mailbox_failures where gmail_message_id = 'm9'`)).rows[0].r).toBeNull();
      // The poll's "did the CRM send this?" lookups are indexed.
      const indexes = (await client.query<{ indexname: string }>(`select indexname from pg_indexes where tablename in ('lead_emails', 'outreach_log', 'received_emails')`)).rows.map(
        (r) => r.indexname,
      );
      expect(indexes).toEqual(expect.arrayContaining(["lead_emails_gmail_message_idx", "outreach_log_gmail_message_idx", "received_emails_history_idx"]));
      // A lead deleted for good takes its emails with it.
      await client.exec(`delete from notifications; delete from lead_status_history; delete from leads`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from received_emails`)).rows[0].n).toBe(0);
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
