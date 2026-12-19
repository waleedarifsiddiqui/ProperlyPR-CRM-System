import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { parseAdminEmails } from "@/server/sign-in-policy";
import { findOrCreateUserFromGoogle, findUserByEmail, findUserById } from "@/server/users";
import { setupTestDb } from "../helpers/db";

const db = setupTestDb();

const initialAdminEmails = parseAdminEmails(
  "waleed@properlypr.com,hunza@properlypr.com,social@properlypr.com",
);

function google(email: string, extra: Record<string, unknown> = {}) {
  return { email, email_verified: true, hd: "properlypr.com", ...extra };
}

async function countUsers() {
  const result = await db().execute<{ n: number }>(sql`select count(*)::int as n from users`);
  return result.rows[0].n;
}

describe("findOrCreateUserFromGoogle", () => {
  it("creates an approved admin for an INITIAL_ADMIN_EMAILS address", async () => {
    const now = new Date("2026-12-19T15:00:00Z");
    const result = await findOrCreateUserFromGoogle(
      db(),
      google("Waleed@properlypr.com", { name: "Waleed", picture: "https://lh3.googleusercontent.com/a/w" }),
      { initialAdminEmails, now },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    expect(result.user).toMatchObject({
      email: "waleed@properlypr.com",
      name: "Waleed",
      image: "https://lh3.googleusercontent.com/a/w",
      role: "admin",
      status: "approved",
      approvedBy: null,
    });
    expect(result.user.approvedAt?.toISOString()).toBe(now.toISOString());
  });

  it("creates a pending rep for anyone else at properlypr.com", async () => {
    const result = await findOrCreateUserFromGoogle(db(), google("new.rep@properlypr.com"), {
      initialAdminEmails,
    });
    expect(result).toMatchObject({
      ok: true,
      created: true,
      user: { email: "new.rep@properlypr.com", role: "rep", status: "pending", approvedAt: null },
    });
  });

  it("updates name and image on a repeat sign-in without touching role or status", async () => {
    const first = await findOrCreateUserFromGoogle(
      db(),
      google("repeat@properlypr.com", { name: "Old Name", picture: "https://example.com/old.png" }),
      { initialAdminEmails },
    );
    if (!first.ok) throw new Error("first sign-in refused");

    const second = await findOrCreateUserFromGoogle(
      db(),
      google("repeat@properlypr.com", { name: "New Name", picture: "https://example.com/new.png" }),
      { initialAdminEmails },
    );
    expect(second).toMatchObject({
      ok: true,
      created: false,
      user: {
        id: first.user.id,
        name: "New Name",
        image: "https://example.com/new.png",
        role: "rep",
        status: "pending",
      },
    });
    const rows = await db().select().from(users).where(eq(users.email, "repeat@properlypr.com"));
    expect(rows).toHaveLength(1);
  });

  it("keeps an approved user's role and a disabled user's status on sign-in", async () => {
    await db().insert(users).values([
      { email: "kept.rep@properlypr.com", role: "rep", status: "approved" },
      { email: "social@properlypr.com", role: "admin", status: "disabled" },
    ]);
    const rep = await findOrCreateUserFromGoogle(db(), google("kept.rep@properlypr.com"), {
      initialAdminEmails,
    });
    expect(rep).toMatchObject({ ok: true, user: { role: "rep", status: "approved" } });
    // An initial admin an admin has since disabled stays disabled.
    const disabled = await findOrCreateUserFromGoogle(db(), google("social@properlypr.com"), {
      initialAdminEmails,
    });
    expect(disabled).toMatchObject({ ok: true, user: { role: "admin", status: "disabled" } });
  });

  it("approves an INITIAL_ADMIN_EMAILS address that was still pending", async () => {
    await db().insert(users).values({ email: "hunza@properlypr.com" });
    const result = await findOrCreateUserFromGoogle(db(), google("hunza@properlypr.com"), {
      initialAdminEmails,
    });
    expect(result).toMatchObject({ ok: true, user: { role: "admin", status: "approved" } });
  });

  it.each([
    ["a gmail.com account", { email: "someone@gmail.com", email_verified: true }],
    ["a look-alike domain", google("someone@properlypr.com.evil.com")],
    ["an unverified email", { ...google("unverified@properlypr.com"), email_verified: false }],
    ["a missing hd", { email: "nohd@properlypr.com", email_verified: true }],
    ["a wrong hd", { ...google("wronghd@properlypr.com"), hd: "gmail.com" }],
    ["a gmail.com address listed as an initial admin", { email: "boss@gmail.com", email_verified: true }],
  ])("never creates a row for %s", async (_label, profile) => {
    const before = await countUsers();
    const result = await findOrCreateUserFromGoogle(db(), profile, {
      initialAdminEmails: new Set([...initialAdminEmails, "boss@gmail.com"]),
    });
    expect(result).toEqual({ ok: false, reason: "not-workspace-account" });
    expect(await countUsers()).toBe(before);
  });

  it("handles two first sign-ins at once: one creates, the other is a repeat", async () => {
    const results = await Promise.all([
      findOrCreateUserFromGoogle(db(), google("race@properlypr.com", { name: "A" }), {
        initialAdminEmails,
      }),
      findOrCreateUserFromGoogle(db(), google("race@properlypr.com", { name: "B" }), {
        initialAdminEmails,
      }),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.map((r) => r.ok && r.created).sort()).toEqual([false, true]);
    const rows = await db().select().from(users).where(eq(users.email, "race@properlypr.com"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "rep", status: "pending" });
  });

  it("ignores a non-https picture", async () => {
    const result = await findOrCreateUserFromGoogle(
      db(),
      google("pic@properlypr.com", { picture: "javascript:alert(1)" }),
      { initialAdminEmails },
    );
    expect(result).toMatchObject({ ok: true, user: { image: null } });
  });
});

describe("user lookups", () => {
  it("finds by id and by email, case-insensitively", async () => {
    const [row] = await db().insert(users).values({ email: "lookup@properlypr.com" }).returning();
    expect((await findUserById(db(), row.id))?.email).toBe("lookup@properlypr.com");
    expect((await findUserByEmail(db(), " Lookup@ProperlyPR.com "))?.id).toBe(row.id);
  });

  it("returns null for unknown or malformed ids", async () => {
    expect(await findUserById(db(), "00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(await findUserById(db(), "not-a-uuid")).toBeNull();
    expect(await findUserByEmail(db(), "nobody@properlypr.com")).toBeNull();
  });
});
