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
      "board_pinned_statuses",
      "can_assign_reps",
      "created_at",
      "disabled_reason",
      "email",
      "id",
      "image",
      "last_sign_in_at",
      "name",
      "phone",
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

  it("0028 (unit 3.7a-1) applies on a database with tasks: the four statuses, the track kinds, tracks and the Settings times", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0028_follow_up_tracks");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const LEAD = "00000000-0000-4000-8000-0000000000b3";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0028_follow_up_tracks"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('00000000-0000-4000-8000-0000000000c3', 'rep28@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('00000000-0000-4000-8000-0000000000a3', 'Before 3.7a');
        insert into leads (id, organization_id, status) values ('${LEAD}', '00000000-0000-4000-8000-0000000000a3', 'no_answer');
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at, status)
          values ('00000000-0000-4000-8000-0000000000f3', '${LEAD}', '00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000c3', 'call_back', 'Call back', now(), 'open');
      `);
      await run(client, "0028_follow_up_tracks");
      // The old task is a plain task (no track); the lead keeps its status; the new statuses and kinds are allowed.
      expect((await client.query<{ t: string | null }>(`select track_id as t from tasks`)).rows[0].t).toBeNull();
      for (const status of ["callback_requested", "missed_meeting", "nurture", "closed_for_now"]) {
        await client.exec(`update leads set status = '${status}' where id = '${LEAD}'`);
      }
      await client.exec(`
        insert into lead_status_history (lead_id, kind, from_status, to_status, source, note) values
          ('${LEAD}', 'track_started', 'no_answer', 'no_answer', 'crm', 'x'),
          ('${LEAD}', 'track_step', 'no_answer', 'no_answer', 'crm', 'x'),
          ('${LEAD}', 'track_ended', 'no_answer', 'closed_for_now', 'crm', 'x');
      `);
      // One active track per lead; known kinds, statuses and variants only.
      const track = (status = "active", kind = "no_answer", variant = "null") =>
        `insert into lead_tracks (lead_id, kind, variant, status, day_one) values ('${LEAD}', '${kind}', ${variant}, '${status}', '2026-12-31') returning id`;
      const first = (await client.query<{ id: string }>(track())).rows[0].id;
      await expect(client.exec(track())).rejects.toThrow();
      await client.exec(track("finished", "nurture", "'after_not_interested'"));
      await expect(client.exec(track("finished", "track2"))).rejects.toThrow();
      await expect(client.exec(track("paused"))).rejects.toThrow();
      await expect(client.exec(track("finished", "nurture", "'other'"))).rejects.toThrow();
      // A step is a task on the track; deleting the track leaves the task as a plain one.
      await client.exec(`update tasks set track_id = '${first}', track_step = 0`);
      await client.exec(`delete from lead_tracks where id = '${first}'`);
      expect((await client.query<{ t: string | null }>(`select track_id as t from tasks`)).rows[0].t).toBeNull();
      // Settings' times: one row, real minutes, two different times.
      await client.exec(`insert into follow_up_settings (id, first_slot_minutes, second_slot_minutes) values ('default', 660, 900)`);
      await expect(client.exec(`insert into follow_up_settings (id, first_slot_minutes, second_slot_minutes) values ('other', 660, 900)`)).rejects.toThrow();
      await expect(client.exec(`update follow_up_settings set second_slot_minutes = 1440`)).rejects.toThrow();
      await expect(client.exec(`update follow_up_settings set second_slot_minutes = 660`)).rejects.toThrow();
      // A lead deleted for good takes its tracks with it.
      await client.exec(`delete from lead_status_history; delete from tasks; delete from leads`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from lead_tracks`)).rows[0].n).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("0029 (unit 3.7a-2) applies on a database with users: the five default templates, users.phone, the checks", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0029_follow_up_templates");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const USER = "00000000-0000-4000-8000-0000000000c4";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0029_follow_up_templates"))) await run(client, tag);
      await client.exec(`insert into users (id, email, role, status) values ('${USER}', 'rep29@properlypr.com', 'rep', 'approved')`);
      await run(client, "0029_follow_up_templates");
      // The user is kept, with no phone; a phone is 10 digits or nothing.
      expect((await client.query<{ phone: string | null }>(`select phone from users where id = '${USER}'`)).rows[0].phone).toBeNull();
      await client.exec(`update users set phone = '4155550100' where id = '${USER}'`);
      await expect(client.exec(`update users set phone = '555-0100' where id = '${USER}'`)).rejects.toThrow();
      // The five defaults, one per step key; a second row for a key is refused.
      const keys = (await client.query<{ key: string }>(`select key from email_templates order by key`)).rows.map((r) => r.key);
      expect(keys).toEqual([
        "follow_up.email_requested.again",
        "follow_up.email_requested.first",
        "follow_up.nurture.30",
        "follow_up.nurture.60",
        "follow_up.nurture.90",
      ]);
      await expect(client.exec(`insert into email_templates (key, subject, body) values ('follow_up.nurture.30', 'x', 'y')`)).rejects.toThrow();
      await expect(client.exec(`insert into email_templates (key, subject, body) values ('other.key', '  ', 'y')`)).rejects.toThrow();
      await expect(client.exec(`insert into email_templates (key, subject, body) values ('other.key', 'x', '')`)).rejects.toThrow();
      // Removing the person who last saved a template keeps the template.
      await client.exec(`update email_templates set updated_by_id = '${USER}' where key = 'follow_up.nurture.30'`);
      await client.exec(`delete from users where id = '${USER}'`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from email_templates`)).rows[0].n).toBe(5);
    } finally {
      await client.close();
    }
  });

  it("0030 (unit 1.2c) applies on a database with users: board pins start as the defaults (null), Do not call can't be pinned", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0030_board_pins");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const USER = "00000000-0000-4000-8000-0000000000c5";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0030_board_pins"))) await run(client, tag);
      await client.exec(
        `insert into users (id, email, role, status, phone) values ('${USER}', 'rep30@properlypr.com', 'rep', 'approved', '4155550100')`,
      );
      await run(client, "0030_board_pins");
      // The person is kept as they were, on the default pins.
      const before = await client.query<{ board_pinned_statuses: string | null; phone: string }>(
        `select board_pinned_statuses, phone from users where id = '${USER}'`,
      );
      expect(before.rows[0]).toEqual({ board_pinned_statuses: null, phone: "4155550100" });
      // Any board statuses, none at all, or back to null; never Do not call or a value that isn't a status.
      await client.exec(`update users set board_pinned_statuses = '{new,nurture}' where id = '${USER}'`);
      await client.exec(`update users set board_pinned_statuses = '{}' where id = '${USER}'`);
      await client.exec(`update users set board_pinned_statuses = null where id = '${USER}'`);
      await expect(client.exec(`update users set board_pinned_statuses = '{new,do_not_call}' where id = '${USER}'`)).rejects.toThrow();
      await expect(client.exec(`update users set board_pinned_statuses = '{new,won}' where id = '${USER}'`)).rejects.toThrow();
    } finally {
      await client.close();
    }
  });

  it("0031 (unit 3.7b) applies on a database with a lead, a call and a step: one AI draft per call, kept with the lead", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0031_ai_email_drafts");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const USER = "00000000-0000-4000-8000-0000000000c6";
    const ORG = "00000000-0000-4000-8000-0000000000d6";
    const LEAD = "00000000-0000-4000-8000-0000000000e6";
    const CALL = "00000000-0000-4000-8000-0000000000f6";
    const CALL2 = "00000000-0000-4000-8000-0000000000f7";
    const TASK = "00000000-0000-4000-8000-0000000000a6";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0031_ai_email_drafts"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('${USER}', 'rep31@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('${ORG}', 'Org 31');
        insert into leads (id, organization_id, status) values ('${LEAD}', '${ORG}', 'email_requested');
        insert into calls (id, source, justcall_call_id, lead_id, match_status) values ('${CALL}', 'justcall', '31', '${LEAD}', 'matched');
        insert into calls (id, source, justcall_call_id, lead_id, match_status) values ('${CALL2}', 'justcall', '32', '${LEAD}', 'matched');
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at) values ('${TASK}', '${LEAD}', '${ORG}', '${USER}', 'send_info', 'Email requested: Send the email within 15 min', now());
      `);
      await run(client, "0031_ai_email_drafts");
      // Nothing is drafted by the migration; the lead, call and task are kept as they were.
      expect((await client.query<{ n: number }>(`select count(*)::int as n from ai_email_drafts`)).rows[0].n).toBe(0);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from tasks`)).rows[0].n).toBe(1);
      await client.exec(
        `insert into ai_email_drafts (lead_id, call_id, task_id, status, subject, body, signed_as_id) values ('${LEAD}', '${CALL}', '${TASK}', 'ready', 'Hello', 'Hi there', '${USER}')`,
      );
      // One draft per call; a ready draft needs a subject and a body; only the known states.
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id) values ('${LEAD}', '${CALL}')`)).rejects.toThrow();
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id, status) values ('${LEAD}', '${CALL2}', 'ready')`)).rejects.toThrow();
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id, status, subject, body) values ('${LEAD}', '${CALL2}', 'ready', ' ', 'x')`)).rejects.toThrow();
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id, status) values ('${LEAD}', '${CALL2}', 'sent')`)).rejects.toThrow();
      // Deleting the step or the person keeps the draft; erasing the lead (db:wipe) removes it.
      await client.exec(`delete from tasks where id = '${TASK}'`);
      await client.exec(`delete from users where id = '${USER}'`);
      const kept = await client.query<{ task_id: string | null; signed_as_id: string | null }>(`select task_id, signed_as_id from ai_email_drafts`);
      expect(kept.rows).toEqual([{ task_id: null, signed_as_id: null }]);
      await client.exec(`delete from leads where id = '${LEAD}'`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from ai_email_drafts`)).rows[0].n).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("0032 (unit 3.7b-2) applies on a database with a first-email draft and a sent email: both kept, step drafts allowed without a call", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0032_ai_drafts_follow_up");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const USER = "00000000-0000-4000-8000-0000000000c7";
    const ORG = "00000000-0000-4000-8000-0000000000d7";
    const LEAD = "00000000-0000-4000-8000-0000000000e7";
    const CALL = "00000000-0000-4000-8000-0000000000f8";
    const TASK = "00000000-0000-4000-8000-0000000000a7";
    const STEP = "00000000-0000-4000-8000-0000000000a8";
    const DRAFT = "00000000-0000-4000-8000-0000000000b7";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0032_ai_drafts_follow_up"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('${USER}', 'rep32@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('${ORG}', 'Org 32');
        insert into leads (id, organization_id, status) values ('${LEAD}', '${ORG}', 'nurture');
        insert into calls (id, source, justcall_call_id, lead_id, match_status) values ('${CALL}', 'justcall', '3201', '${LEAD}', 'matched');
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at) values ('${TASK}', '${LEAD}', '${ORG}', '${USER}', 'send_info', 'Email requested: Send the email within 15 min', now());
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at) values ('${STEP}', '${LEAD}', '${ORG}', '${USER}', 'follow_up', 'Nurture: Call and email after 30 days', now());
        insert into ai_email_drafts (id, lead_id, call_id, task_id, status, subject, body) values ('${DRAFT}', '${LEAD}', '${CALL}', '${TASK}', 'ready', 'Hello', 'Hi there');
        insert into lead_emails (lead_id, from_email, to_email, subject, gmail_message_id) values ('${LEAD}', 'hunza.k@properlypr.com', 'a@example.org', 'Sent before', 'gm-32');
      `);
      await run(client, "0032_ai_drafts_follow_up");
      // The 3.7b draft is kept as the first email's, generation 1; the earlier email has no kept text.
      const [kept] = (
        await client.query<{ template_key: string; generation: number; call_id: string; sources: unknown }>(
          `select template_key, generation, call_id, sources from ai_email_drafts where id = '${DRAFT}'`,
        )
      ).rows;
      expect(kept).toEqual({ template_key: "follow_up.email_requested.first", generation: 1, call_id: CALL, sources: null });
      expect((await client.query<{ body_text: string | null }>(`select body_text from lead_emails`)).rows).toEqual([{ body_text: null }]);
      // A follow-up step's draft has no call and is one per step and generation.
      await client.exec(
        `insert into ai_email_drafts (lead_id, task_id, template_key, generation, sources) values ('${LEAD}', '${STEP}', 'follow_up.nurture.30', 1, '{"calls":[],"sent":[],"replies":[]}')`,
      );
      await expect(client.exec(`insert into ai_email_drafts (lead_id, task_id, template_key, generation) values ('${LEAD}', '${STEP}', 'follow_up.nurture.30', 1)`)).rejects.toThrow();
      await client.exec(`insert into ai_email_drafts (lead_id, task_id, template_key, generation) values ('${LEAD}', '${STEP}', 'follow_up.nurture.30', 2)`);
      await expect(client.exec(`insert into ai_email_drafts (lead_id, task_id, template_key, generation) values ('${LEAD}', '${STEP}', 'follow_up.nurture.30', 4)`)).rejects.toThrow();
      // The first email's draft needs its call; the others never have one; only the five keys.
      await expect(client.exec(`insert into ai_email_drafts (lead_id, task_id) values ('${LEAD}', '${TASK}')`)).rejects.toThrow();
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id, task_id, template_key) values ('${LEAD}', '${CALL}', '${STEP}', 'follow_up.nurture.60')`)).rejects.toThrow();
      await expect(client.exec(`insert into ai_email_drafts (lead_id, task_id, template_key) values ('${LEAD}', '${STEP}', 'follow_up.other')`)).rejects.toThrow();
      // Still one draft per call for the first email.
      await expect(client.exec(`insert into ai_email_drafts (lead_id, call_id) values ('${LEAD}', '${CALL}')`)).rejects.toThrow();
      // Erasing the lead (db:wipe) removes them all.
      await client.exec(`delete from leads where id = '${LEAD}'`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from ai_email_drafts`)).rows[0].n).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("0033 (unit 3.7c) applies on a database with a running track and an edited template: both kept, track 2's kinds and templates added", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0033_meeting_tracks");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000d8";
    const LEAD = "00000000-0000-4000-8000-0000000000e8";
    const TRACK = "00000000-0000-4000-8000-0000000000b8";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0033_meeting_tracks"))) await run(client, tag);
      // Before 0033 a Meeting booked track can't be stored.
      await client.exec(`
        insert into organizations (id, name) values ('${ORG}', 'Org 33');
        insert into leads (id, organization_id, status) values ('${LEAD}', '${ORG}', 'no_answer');
        insert into lead_tracks (id, lead_id, kind, day_one) values ('${TRACK}', '${LEAD}', 'no_answer', '2026-12-30');
        insert into email_templates (key, subject, body) values ('follow_up.meeting.invite', 'Edited by hand', 'Kept as it is');
      `);
      await expect(client.exec(`insert into lead_tracks (lead_id, kind, day_one, status) values ('${LEAD}', 'meeting', '2026-12-30', 'stopped')`)).rejects.toThrow();
      await run(client, "0033_meeting_tracks");
      // The running track is kept; track 2's kinds are allowed, nothing else.
      expect((await client.query<{ kind: string; status: string }>(`select kind, status from lead_tracks where id = '${TRACK}'`)).rows).toEqual([
        { kind: "no_answer", status: "active" },
      ]);
      await client.exec(`insert into lead_tracks (lead_id, kind, day_one, status) values ('${LEAD}', 'meeting', '2026-12-30', 'stopped')`);
      await client.exec(`insert into lead_tracks (lead_id, kind, day_one, status) values ('${LEAD}', 'missed_meeting', '2026-12-30', 'finished')`);
      await expect(client.exec(`insert into lead_tracks (lead_id, kind, day_one, status) values ('${LEAD}', 'proposal', '2026-12-30', 'stopped')`)).rejects.toThrow();
      // Ten templates now; one that was already there is left as it was.
      const keys = (await client.query<{ key: string }>(`select key from email_templates order by key`)).rows.map((r) => r.key);
      expect(keys).toEqual([
        "follow_up.email_requested.again",
        "follow_up.email_requested.first",
        "follow_up.meeting.confirm",
        "follow_up.meeting.invite",
        "follow_up.meeting.link",
        "follow_up.missed_meeting.day3",
        "follow_up.missed_meeting.new_times",
        "follow_up.nurture.30",
        "follow_up.nurture.60",
        "follow_up.nurture.90",
      ]);
      expect((await client.query<{ subject: string }>(`select subject from email_templates where key = 'follow_up.meeting.invite'`)).rows[0].subject).toBe(
        "Edited by hand",
      );
      // AI drafts still only take rule 9a's five keys (0032's check): a track 2 key can't be stored as a draft.
      await client.exec(`insert into ai_email_drafts (lead_id, template_key, generation) values ('${LEAD}', 'follow_up.nurture.30', 1)`);
      await expect(
        client.exec(`insert into ai_email_drafts (lead_id, template_key, generation) values ('${LEAD}', 'follow_up.meeting.invite', 1)`),
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  });

  it("0034 (unit 2.17) applies on a database with queued and done removals: kept as they were, a request can be stored", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0034_campaign_import");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000d9";
    const LEAD = "00000000-0000-4000-8000-0000000000e9";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0034_campaign_import"))) await run(client, tag);
      await client.exec(`
        insert into organizations (id, name) values ('${ORG}', 'Org 34');
        insert into leads (id, organization_id, phone, do_not_call, status) values ('${LEAD}', '${ORG}', '6095550134', true, 'do_not_call');
        insert into outreach_removals (lead_id, target, reason, status) values ('${LEAD}', 'justcall', 'do_not_call', 'done');
        insert into outreach_removals (lead_id, target, reason) values ('${LEAD}', 'sales_dialer', 'do_not_call');
      `);
      await run(client, "0034_campaign_import");
      expect((await client.query<{ target: string; request: unknown }>(`select target, request from outreach_removals order by target`)).rows).toEqual([
        { target: "justcall", request: null },
        { target: "sales_dialer", request: null },
      ]);
      await client.exec(`
        update outreach_removals set request = '{"campaigns":[{"campaignId":"3458521","campaignName":"Spring","phone":"+16095550134","dialerContactId":"88"}]}'
        where target = 'sales_dialer';
      `);
      const [row] = (await client.query<{ request: { campaigns: { campaignId: string }[] } }>(`select request from outreach_removals where target = 'sales_dialer'`)).rows;
      expect(row.request.campaigns[0].campaignId).toBe("3458521");
    } finally {
      await client.close();
    }
  });

  it("0035 (unit 3.2b) applies on a database with overdue leads and due steps: the backlog is marked, nothing announced, the new kinds allowed", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0035_notifications_part2");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000da";
    const PAST = "00000000-0000-4000-8000-0000000000ea";
    const FUTURE = "00000000-0000-4000-8000-0000000000eb";
    const NO_DATE = "00000000-0000-4000-8000-0000000000ec";
    const TRACK = "00000000-0000-4000-8000-0000000000ba";
    const DUE = "00000000-0000-4000-8000-0000000000fa";
    const LATER = "00000000-0000-4000-8000-0000000000fb";
    const PLAIN = "00000000-0000-4000-8000-0000000000fc";
    const REP = "00000000-0000-4000-8000-0000000000aa";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0035_notifications_part2"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('${REP}', 'rep35@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('${ORG}', 'Org 35');
        insert into leads (id, organization_id, due_date, assigned_rep_id) values
          ('${PAST}', '${ORG}', (now() at time zone 'America/New_York')::date - 3, '${REP}'),
          ('${FUTURE}', '${ORG}', (now() at time zone 'America/New_York')::date + 3, '${REP}'),
          ('${NO_DATE}', '${ORG}', null, '${REP}');
        insert into lead_tracks (id, lead_id, kind, day_one) values ('${TRACK}', '${PAST}', 'no_answer', '2026-12-30');
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at, track_id, track_step) values
          ('${DUE}', '${PAST}', '${ORG}', '${REP}', 'call_back', 'No answer: Day 3 call', now() - interval '2 days', '${TRACK}', 0),
          ('${LATER}', '${PAST}', '${ORG}', '${REP}', 'call_back', 'No answer: Day 6 call', now() + interval '2 days', '${TRACK}', 1);
        insert into tasks (id, lead_id, organization_id, owner_id, type, title, due_at) values
          ('${PLAIN}', '${PAST}', '${ORG}', '${REP}', 'custom', 'Own task', now() - interval '2 days');
        insert into notifications (user_id, kind, lead_id) values ('${REP}', 'lead_assigned', '${PAST}');
      `);
      // Before 0035 a step_due notification can't be stored.
      await expect(client.exec(`insert into notifications (user_id, kind, lead_id) values ('${REP}', 'step_due', '${PAST}')`)).rejects.toThrow();
      await run(client, "0035_notifications_part2");
      // The lead already past its date is marked with nobody told; the others aren't marked.
      expect((await client.query<{ lead_id: string; user_id: string | null }>(`select lead_id, user_id from lead_overdue_notices`)).rows).toEqual([
        { lead_id: PAST, user_id: null },
      ]);
      // The step already due is marked as announced; the later step and the person's own task aren't.
      const marked = (await client.query<{ id: string; marked: boolean }>(`select id, due_notified_at is not null as marked from tasks order by id`)).rows;
      expect(marked).toEqual([
        { id: DUE, marked: true },
        { id: LATER, marked: false },
        { id: PLAIN, marked: false },
      ]);
      // Nothing was announced: the one notification is the one that was there.
      expect((await client.query<{ kind: string }>(`select kind from notifications`)).rows).toEqual([{ kind: "lead_assigned" }]);
      // The new kinds and columns; a digest needs its rep and day, and is once per admin, rep and day.
      await client.exec(`insert into notifications (user_id, kind, lead_id, task_id, details) values ('${REP}', 'step_due', '${PAST}', '${DUE}', '{"stepName":"Day 3 call"}')`);
      await expect(client.exec(`insert into notifications (user_id, kind) values ('${REP}', 'overdue_digest')`)).rejects.toThrow();
      await client.exec(`insert into notifications (user_id, kind, subject_user_id, for_day, details) values ('${REP}', 'overdue_digest', '${REP}', '2027-01-04', '{"count":3}')`);
      await expect(
        client.exec(`insert into notifications (user_id, kind, subject_user_id, for_day) values ('${REP}', 'overdue_digest', '${REP}', '2027-01-04')`),
      ).rejects.toThrow();
      await expect(client.exec(`insert into notifications (user_id, kind) values ('${REP}', 'mention')`)).rejects.toThrow();
      // Deleting the step keeps its notification (no task); the settings row takes one id and a real time of day.
      await client.exec(`delete from tasks where id = '${DUE}'`);
      expect((await client.query<{ task_id: string | null }>(`select task_id from notifications where kind = 'step_due'`)).rows).toEqual([{ task_id: null }]);
      await client.exec(`insert into notification_settings (id) values ('default')`);
      expect((await client.query<{ digest_minutes: number }>(`select digest_minutes from notification_settings`)).rows).toEqual([{ digest_minutes: 540 }]);
      await expect(client.exec(`insert into notification_settings (id) values ('other')`)).rejects.toThrow();
      await expect(client.exec(`update notification_settings set digest_minutes = 1440`)).rejects.toThrow();
    } finally {
      await client.close();
    }
  });

  it("0036 (unit 5.1) applies on a database with received emails: nobody has read anything yet, one mark per person and email, gone with either", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0036_sales_inbox");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000d6";
    const LEAD = "00000000-0000-4000-8000-0000000000e6";
    const MAIL = "00000000-0000-4000-8000-0000000000f6";
    const OTHER = "00000000-0000-4000-8000-0000000000f7";
    const REP = "00000000-0000-4000-8000-0000000000a6";
    const ADMIN = "00000000-0000-4000-8000-0000000000a7";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0036_sales_inbox"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('${REP}', 'rep36@properlypr.com', 'rep', 'approved'), ('${ADMIN}', 'admin36@properlypr.com', 'admin', 'approved');
        insert into organizations (id, name) values ('${ORG}', 'Org 36');
        insert into leads (id, organization_id, assigned_rep_id) values ('${LEAD}', '${ORG}', '${REP}');
        insert into received_emails (id, gmail_message_id, gmail_thread_id, lead_id, from_email, received_at) values
          ('${MAIL}', 'gm-36', 'th-36', '${LEAD}', 'maria@example.org', now()),
          ('${OTHER}', 'gm-37', 'th-37', null, 'stranger@example.net', now());
      `);
      await run(client, "0036_sales_inbox");
      // Nothing is marked read by the migration; the emails are untouched.
      expect((await client.query<{ n: number }>(`select count(*)::int as n from received_email_reads`)).rows).toEqual([{ n: 0 }]);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from received_emails`)).rows).toEqual([{ n: 2 }]);
      // One mark per person and email; per person.
      await client.exec(`insert into received_email_reads (user_id, received_email_id) values ('${REP}', '${MAIL}'), ('${ADMIN}', '${MAIL}')`);
      await expect(client.exec(`insert into received_email_reads (user_id, received_email_id) values ('${REP}', '${MAIL}')`)).rejects.toThrow();
      await expect(
        client.exec(`insert into received_email_reads (user_id, received_email_id) values ('${REP}', '00000000-0000-4000-8000-0000000000ff')`),
      ).rejects.toThrow();
      // Deleting the person deletes their marks only; deleting the email deletes the rest.
      await client.exec(`delete from users where id = '${REP}'`);
      expect((await client.query<{ user_id: string }>(`select user_id from received_email_reads`)).rows).toEqual([{ user_id: ADMIN }]);
      await client.exec(`delete from received_emails where id = '${MAIL}'`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from received_email_reads`)).rows).toEqual([{ n: 0 }]);
    } finally {
      await client.close();
    }
  });

  it("0037 (unit 5.2) signs the shipped templates ProperlyPR with {company_phone}, keeps an admin's words, and adds the company phone row", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0037_company_phone");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const { DEFAULT_FOLLOW_UP_TEMPLATES } = await import("@/lib/email-templates");
    const client = new PGlite();
    const ADMIN = "00000000-0000-4000-8000-0000000000b7";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0037_company_phone"))) await run(client, tag);
      // Before 0037: the ten shipped texts are signed by the rep. An admin changed one, keeping the rep's placeholders.
      const before = await client.query<{ key: string; body: string }>(`select key, body from email_templates order by key`);
      expect(before.rows).toHaveLength(10);
      for (const row of before.rows) expect(row.body, row.key).toContain("{rep_name}");
      await client.exec(`
        insert into users (id, email, role, status) values ('${ADMIN}', 'admin37@properlypr.com', 'admin', 'approved');
        update email_templates set subject = 'From {rep_name}', body = E'Hi {first_name}, call me on {rep_phone}.\\n\\nThanks,\\n{rep_name}\\nProperlyPR', updated_by_id = '${ADMIN}'
          where key = 'follow_up.nurture.60';
      `);
      await run(client, "0037_company_phone");
      const after = await client.query<{ key: string; subject: string; body: string; updated_by_id: string | null }>(
        `select key, subject, body, updated_by_id from email_templates order by key`,
      );
      for (const row of after.rows) {
        expect(`${row.subject}\n${row.body}`, row.key).not.toMatch(/\{rep_(name|phone)\}/);
        if (row.key === "follow_up.nurture.60") continue;
        // Untouched by anyone: exactly the new shipped text.
        const key = row.key as keyof typeof DEFAULT_FOLLOW_UP_TEMPLATES;
        expect({ subject: row.subject, body: row.body }, key).toEqual(DEFAULT_FOLLOW_UP_TEMPLATES[key]);
        expect(row.updated_by_id).toBeNull();
      }
      // The admin's text keeps their words; the rep's name under it goes, the rep's phone becomes the company phone.
      expect(after.rows.find((r) => r.key === "follow_up.nurture.60")).toMatchObject({
        subject: "From ProperlyPR",
        body: "Hi {first_name}, call me on {company_phone}.\n\nThanks,\nProperlyPR",
        updated_by_id: ADMIN,
      });
      // The company phone: one row at most, 10 digits or none; removing its editor keeps it.
      await client.exec(`insert into company_settings (id, phone, updated_by_id) values ('default', '2125550199', '${ADMIN}')`);
      await expect(client.exec(`insert into company_settings (id) values ('other')`)).rejects.toThrow();
      await expect(client.exec(`update company_settings set phone = '555'`)).rejects.toThrow();
      await client.exec(`update company_settings set phone = null`);
      await client.exec(`delete from users where id = '${ADMIN}'`);
      expect((await client.query(`select id, phone, updated_by_id from company_settings`)).rows).toEqual([{ id: "default", phone: null, updated_by_id: null }]);
    } finally {
      await client.close();
    }
  });

  it("0038 (unit 5.6) applies on a database with leads: one calendar per person, meetings checked, gone with their lead", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0038_meetings");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000d8";
    const LEAD = "00000000-0000-4000-8000-0000000000e8";
    const REP = "00000000-0000-4000-8000-0000000000a8";
    const MEETING = "00000000-0000-4000-8000-0000000000f8";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0038_meetings"))) await run(client, tag);
      await client.exec(`
        insert into users (id, email, role, status) values ('${REP}', 'rep38@properlypr.com', 'rep', 'approved');
        insert into organizations (id, name) values ('${ORG}', 'Org 38');
        insert into leads (id, organization_id, assigned_rep_id, status) values ('${LEAD}', '${ORG}', '${REP}', 'interested');
        insert into lead_status_history (lead_id, from_status, to_status, note) values ('${LEAD}', null, 'interested', 'before');
      `);
      await run(client, "0038_meetings");
      // Existing rows are untouched; the new history kind and source work.
      expect((await client.query<{ n: number }>(`select count(*)::int as n from lead_status_history`)).rows).toEqual([{ n: 1 }]);
      await client.exec(
        `insert into lead_status_history (lead_id, kind, from_status, to_status, source, note) values ('${LEAD}', 'meeting', 'interested', 'interested', 'calendar', 'moved')`,
      );
      // One calendar connection per person.
      const connection = `insert into calendar_connections (user_id, google_email, google_sub, scope, refresh_token_enc) values ('${REP}', 'rep38@properlypr.com', 'sub', 's', 'enc')`;
      await client.exec(connection);
      await expect(client.exec(connection)).rejects.toThrow();
      // A meeting: known status and outcome, a cancellation has its time, it ends after it starts, one row per event.
      const meeting = (id: string, extra = "", values = "") =>
        `insert into meetings (id, lead_id, organizer_id, organizer_email, calendar_event_id, title, starts_at, ends_at, lead_email${extra}) values ('${id}', '${LEAD}', '${REP}', 'rep38@properlypr.com', 'ev-${id.slice(-2)}', 'T', '2027-01-05T15:00:00Z', '2027-01-05T15:30:00Z', 'maria@example.org'${values})`;
      await client.exec(meeting(MEETING));
      expect((await client.query(`select status, guests from meetings`)).rows).toEqual([{ status: "scheduled", guests: [] }]);
      await expect(client.exec(meeting(MEETING.replace("f8", "f9"), ", status", ", 'deleted'"))).rejects.toThrow();
      await expect(client.exec(meeting(MEETING.replace("f8", "fa"), ", status", ", 'cancelled'"))).rejects.toThrow();
      await expect(client.exec(meeting(MEETING.replace("f8", "fb"), ", outcome", ", 'great'"))).rejects.toThrow();
      await expect(client.exec(meeting(MEETING.replace("f8", "fc"), ", cancelled_by", ", 'someone'"))).rejects.toThrow();
      await expect(
        client.exec(
          `insert into meetings (lead_id, organizer_email, calendar_event_id, title, starts_at, ends_at, lead_email) values ('${LEAD}', 'rep38@properlypr.com', 'ev-f8', 'T', now(), now() + interval '1 hour', 'm@example.org')`,
        ),
      ).rejects.toThrow();
      await expect(
        client.exec(
          `insert into meetings (lead_id, organizer_email, calendar_event_id, title, starts_at, ends_at, lead_email) values ('${LEAD}', 'rep38@properlypr.com', 'ev-x', 'T', now(), now(), 'm@example.org')`,
        ),
      ).rejects.toThrow();
      // Removing the organizer keeps the meeting; removing the lead removes it; removing the person removes their connection.
      await client.exec(`delete from users where id = '${REP}'`);
      expect((await client.query(`select organizer_id from meetings where id = '${MEETING}'`)).rows).toEqual([{ organizer_id: null }]);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from calendar_connections`)).rows).toEqual([{ n: 0 }]);
      await client.exec(`delete from leads where id = '${LEAD}'`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from meetings`)).rows).toEqual([{ n: 0 }]);
    } finally {
      await client.close();
    }
  });

  it("0039 (unit 3.7e) marks the status rows that logged an outcome under the earlier rules, and nothing else", async () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.at(-1)).toBe("0039_outcome_rows");
    const run = async (client: PGlite, tag: string) => {
      const text = readFileSync(path.join(process.cwd(), "drizzle", `${tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
    };
    const client = new PGlite();
    const ORG = "00000000-0000-4000-8000-0000000000d9";
    const LEAD = "00000000-0000-4000-8000-0000000000e9";
    try {
      for (const tag of tags.slice(0, tags.indexOf("0039_outcome_rows"))) await run(client, tag);
      await client.exec(`
        insert into organizations (id, name) values ('${ORG}', 'Org 39');
        insert into leads (id, organization_id, status) values ('${LEAD}', '${ORG}', 'nurture');
        insert into lead_status_history (lead_id, kind, from_status, to_status, source, note) values
          ('${LEAD}', 'status_change', null, 'new', 'manual', 'Added by hand'),
          ('${LEAD}', 'status_change', 'new', 'no_answer', 'manual', 'Rang out'),
          ('${LEAD}', 'status_change', 'no_answer', 'interested', 'manual', null),
          ('${LEAD}', 'status_change', 'interested', 'nurture', 'manual', '   '),
          ('${LEAD}', 'status_change', 'nurture', 'voicemail', 'justcall', null),
          ('${LEAD}', 'status_change', 'voicemail', 'email_requested', 'instantly', 'Replied'),
          ('${LEAD}', 'track_ended', 'email_requested', 'nurture', 'crm', 'Moved to Nurture.'),
          ('${LEAD}', 'note', 'nurture', 'nurture', 'manual', 'A note');
      `);
      await run(client, "0039_outcome_rows");
      const marked = await client.query<{ to_status: string; source: string }>(
        `select to_status, source from lead_status_history where logs_outcome order by to_status`,
      );
      // A person's change with a note, and JustCall's change; not the first row, a blank note, Instantly, the CRM or a note.
      expect(marked.rows).toEqual([
        { to_status: "no_answer", source: "manual" },
        { to_status: "voicemail", source: "justcall" },
      ]);
      // New rows default to false.
      await client.exec(`insert into lead_status_history (lead_id, from_status, to_status) values ('${LEAD}', 'nurture', 'interested')`);
      expect((await client.query<{ n: number }>(`select count(*)::int as n from lead_status_history where logs_outcome`)).rows).toEqual([{ n: 2 }]);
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
