import { desc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/db/client";
import { leads, organizations, userEvents, users, type User } from "@/db/schema";
import { describeUserEvent } from "@/lib/user-types";
import { ForbiddenError, InvalidInputError } from "@/server/errors";
import { eventForViewer, subscribeToEvents, type WorkspaceEvent } from "@/server/events";
import { assignRep, getLead } from "@/server/leads";
import { DOMAIN_REFUSED_MESSAGE, parseAdminEmails } from "@/server/sign-in-policy";
import {
  addUser,
  approveUser,
  changeUserRole,
  disableUser,
  enableUser,
  getPendingUserCount,
  getUsersOverview,
  rejectUser,
  removeUser,
  setCanAssignReps,
} from "@/server/user-admin";
import { refuseUserChange } from "@/server/user-rules";
import { findOrCreateUserFromGoogle } from "@/server/users";
import { setupTestDb } from "../helpers/db";

/**
 * Settings → Users (unit 1.3) against a real (in-memory) database, through
 * the REAL requireUser()/requireAdmin() in src/server/auth.ts: only Auth.js's
 * cookie decryption is replaced (the session says "this user id"), so a role
 * or status change in the database decides the next call exactly as it does
 * in the app.
 */

const session = vi.hoisted(() => ({ userId: null as string | null, db: null as unknown }));

vi.mock("next-auth", () => ({
  default: () => ({
    handlers: {},
    auth: async () => (session.userId ? { user: { id: session.userId } } : null),
    signIn: async () => {},
    signOut: async () => {},
  }),
}));
vi.mock("next/cache", () => ({ io: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));

const db = setupTestDb();

async function makeUser(
  email: string,
  values: Partial<Pick<User, "name" | "role" | "status" | "canAssignReps">> = {},
): Promise<User> {
  const [row] = await db()
    .insert(users)
    .values({ email, name: values.name ?? email.split("@")[0], role: "rep", status: "approved", ...values })
    .returning();
  return row;
}

async function row(id: string): Promise<User | undefined> {
  const [found] = await db().select().from(users).where(eq(users.id, id));
  return found;
}

async function eventsFor(subjectEmail: string) {
  return db()
    .select()
    .from(userEvents)
    .where(eq(userEvents.subjectEmail, subjectEmail))
    .orderBy(desc(userEvents.createdAt));
}

function signedInAs(user: { id: string } | null) {
  session.userId = user?.id ?? null;
}

let admin: User;
let rep: User;
let n = 0;
/** A fresh address per test so tests don't depend on each other's rows. */
const unique = (label: string) => `${label}.${++n}@properlypr.com`;

beforeEach(async () => {
  session.db = db() as Database;
  admin = (await db().select().from(users).where(eq(users.email, "admin@properlypr.com")))[0];
  if (!admin) {
    admin = await makeUser("admin@properlypr.com", { name: "Ada Admin", role: "admin" });
    await makeUser("second.admin@properlypr.com", { name: "Ben Admin", role: "admin" });
    rep = await makeUser("rep@properlypr.com", { name: "Rita Rep" });
  }
  signedInAs(admin);
});

describe("admins only", () => {
  it("refuses an approved rep on every function, and changes nothing", async () => {
    const target = await makeUser(unique("target"), { status: "pending" });
    signedInAs(rep);
    const calls: [string, () => Promise<unknown>][] = [
      ["getUsersOverview", () => getUsersOverview()],
      ["getPendingUserCount", () => getPendingUserCount()],
      ["approveUser", () => approveUser(target.id, "rep")],
      ["rejectUser", () => rejectUser(target.id, "no")],
      ["changeUserRole", () => changeUserRole(admin.id, "rep")],
      ["setCanAssignReps", () => setCanAssignReps(rep.id, true)],
      ["disableUser", () => disableUser(admin.id)],
      ["enableUser", () => enableUser(target.id)],
      ["removeUser", () => removeUser(target.id)],
      ["addUser", () => addUser(unique("sneaky"), "admin")],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect((await row(target.id))?.status).toBe("pending");
    expect((await row(admin.id))?.role).toBe("admin");
    expect((await row(rep.id))?.canAssignReps).toBe(false);
    expect(await eventsFor(target.email)).toHaveLength(0);
  });

  it("redirects signed-out, pending and disabled callers instead of answering", async () => {
    signedInAs(null);
    await expect(getUsersOverview()).rejects.toThrow("NEXT_REDIRECT /sign-in");
    signedInAs(await makeUser(unique("waiting"), { status: "pending" }));
    await expect(getUsersOverview()).rejects.toThrow("NEXT_REDIRECT /pending");
    signedInAs(await makeUser(unique("off.admin"), { role: "admin", status: "disabled" }));
    await expect(getUsersOverview()).rejects.toThrow("NEXT_REDIRECT /auth/end-session");
  });
});

describe("approving and rejecting sign-ups", () => {
  it("approves a pending user as a rep, records who and when, and writes the history", async () => {
    const person = await makeUser(unique("newbie"), { status: "pending" });
    const approved = await approveUser(person.id, "rep");
    expect(approved).toMatchObject({ id: person.id, role: "rep", status: "approved" });
    const after = await row(person.id);
    expect(after).toMatchObject({ status: "approved", role: "rep", approvedBy: admin.id });
    expect(after?.approvedAt).toBeInstanceOf(Date);
    const [event] = await eventsFor(person.email);
    expect(event).toMatchObject({ action: "approved", actorId: admin.id, subjectId: person.id, details: { role: "rep" } });
  });

  it("approves as an admin", async () => {
    const person = await makeUser(unique("boss"), { status: "pending" });
    await approveUser(person.id, "admin");
    expect(await row(person.id)).toMatchObject({ status: "approved", role: "admin" });
  });

  it("won't approve someone who isn't waiting, or with a made-up role", async () => {
    const person = await makeUser(unique("already"));
    await expect(approveUser(person.id, "rep")).rejects.toBeInstanceOf(InvalidInputError);
    const waiting = await makeUser(unique("waiting"), { status: "pending" });
    await expect(approveUser(waiting.id, "owner" as "admin")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(approveUser("not-a-uuid", "rep")).rejects.toThrow("no longer in the team list");
    expect((await row(waiting.id))?.status).toBe("pending");
  });

  it("rejects a sign-up by disabling it with the reason, so signing in again is refused", async () => {
    const person = await makeUser(unique("stranger"), { status: "pending" });
    await rejectUser(person.id, "  Not on the sales team  ");
    expect(await row(person.id)).toMatchObject({ status: "disabled", disabledReason: "Not on the sales team" });
    const [event] = await eventsFor(person.email);
    expect(event).toMatchObject({ action: "rejected", details: { reason: "Not on the sales team" } });

    const again = await findOrCreateUserFromGoogle(
      db(),
      { email: person.email, email_verified: true, hd: "properlypr.com" },
      { initialAdminEmails: parseAdminEmails("") },
    );
    expect(again).toMatchObject({ ok: true, created: false, user: { status: "disabled" } });
  });

  it("refuses a reason that is too long", async () => {
    const person = await makeUser(unique("long"), { status: "pending" });
    await expect(rejectUser(person.id, "x".repeat(501))).rejects.toBeInstanceOf(InvalidInputError);
    expect((await row(person.id))?.status).toBe("pending");
  });
});

describe("roles, permissions, disable, enable and remove", () => {
  it("changes a rep to an admin and back, with the history", async () => {
    const person = await makeUser(unique("promo"));
    await changeUserRole(person.id, "admin");
    expect((await row(person.id))?.role).toBe("admin");
    await changeUserRole(person.id, "rep");
    expect((await row(person.id))?.role).toBe("rep");
    const events = await eventsFor(person.email);
    expect(events.map((e) => e.details)).toEqual([
      { from: "admin", to: "rep" },
      { from: "rep", to: "admin" },
    ]);
  });

  it("grants and takes away the assign-reps permission, with the history", async () => {
    const person = await makeUser(unique("assigner"));
    await setCanAssignReps(person.id, true);
    expect((await row(person.id))?.canAssignReps).toBe(true);
    await setCanAssignReps(person.id, false);
    expect((await row(person.id))?.canAssignReps).toBe(false);
    const events = await eventsFor(person.email);
    expect(events.map((e) => [e.action, e.details])).toEqual([
      ["permission_changed", { canAssignReps: false }],
      ["permission_changed", { canAssignReps: true }],
    ]);
  });

  it("disables and re-enables a user; while disabled their session is denied", async () => {
    const person = await makeUser(unique("leaver"));
    await disableUser(person.id, "Left the company");
    expect(await row(person.id)).toMatchObject({ status: "disabled", disabledReason: "Left the company" });

    // Their own next request: the real requireUser() signs them out.
    signedInAs(person);
    await expect(getLead("00000000-0000-4000-8000-000000000000")).rejects.toThrow("NEXT_REDIRECT /auth/end-session");

    signedInAs(admin);
    await enableUser(person.id);
    expect(await row(person.id)).toMatchObject({ status: "approved", disabledReason: null });
    expect((await eventsFor(person.email)).map((e) => e.action)).toEqual(["enabled", "disabled"]);
  });

  it("a removed user's leftover session is denied too", async () => {
    const person = await makeUser(unique("gone"));
    await removeUser(person.id);
    signedInAs(person);
    await expect(getLead("00000000-0000-4000-8000-000000000000")).rejects.toThrow("NEXT_REDIRECT /auth/end-session");
  });

  it("removes an account with no activity and keeps the history by email", async () => {
    const person = await makeUser(unique("typo"));
    const removed = await removeUser(person.id);
    expect(removed.email).toBe(person.email);
    expect(await row(person.id)).toBeUndefined();
    const [event] = await eventsFor(person.email);
    expect(event).toMatchObject({ action: "removed", subjectId: null, actorId: admin.id });
  });

  it("refuses to remove someone with activity and points to Disable", async () => {
    const person = await makeUser(unique("worker"));
    const [org] = await db().insert(organizations).values({ name: "Busy Org", assignedRepId: person.id }).returning();
    await db().insert(leads).values({ organizationId: org.id, assignedRepId: person.id });
    await expect(removeUser(person.id)).rejects.toThrow("Disable them instead");
    expect(await row(person.id)).toBeDefined();
  });
});

describe("safety rails", () => {
  it("an admin can't demote, disable or remove themselves", async () => {
    await expect(changeUserRole(admin.id, "rep")).rejects.toThrow("You can't change your own role");
    await expect(disableUser(admin.id)).rejects.toThrow("You can't disable your own account");
    await expect(removeUser(admin.id)).rejects.toThrow("You can't remove your own account");
    expect(await row(admin.id)).toMatchObject({ role: "admin", status: "approved" });
    expect(await eventsFor(admin.email)).toHaveLength(0);
  });

  it("refuses the last approved admin, whoever asks", () => {
    const last = { id: "a", role: "admin" as const, status: "approved" as const };
    for (const change of ["demote", "disable", "remove"] as const) {
      expect(refuseUserChange({ id: "b" }, last, change, 1)).toMatch(/last admin/);
      expect(refuseUserChange({ id: "b" }, last, change, 2)).toBeNull();
      expect(refuseUserChange({ id: "a" }, last, change, 5)).toMatch(/your own/);
    }
    // A disabled admin isn't one of the approved admins the rule protects.
    expect(refuseUserChange({ id: "b" }, { ...last, status: "disabled" }, "remove", 1)).toBeNull();
    expect(refuseUserChange({ id: "b" }, { id: "c", role: "rep", status: "approved" }, "disable", 1)).toBeNull();
  });

  it("never leaves the CRM without an approved admin", async () => {
    // A fresh pair: Ada demotes the other admin, who then can't act any more,
    // and Ada can't remove herself, so one approved admin always remains.
    const second = await makeUser(unique("deputy"), { role: "admin" });
    await changeUserRole(second.id, "rep");
    signedInAs(second);
    await expect(changeUserRole(admin.id, "rep")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(disableUser(admin.id)).rejects.toBeInstanceOf(ForbiddenError);
    signedInAs(admin);
    const [{ n }] = (
      await db().execute<{ n: number }>(
        sql`select count(*)::int as n from users where role = 'admin' and status = 'approved'`,
      )
    ).rows;
    expect(n).toBeGreaterThanOrEqual(1);
    expect((await row(admin.id))?.role).toBe("admin");
  });

  it("an admin demoted a moment ago can't use a stale page", async () => {
    const deputy = await makeUser(unique("stale"), { role: "admin" });
    const victim = await makeUser(unique("victim"));
    await changeUserRole(deputy.id, "rep");
    signedInAs(deputy);
    await expect(disableUser(victim.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await row(victim.id))?.status).toBe("approved");
  });
});

describe("adding a user (done rule 1)", () => {
  it("adds a properlypr.com address pre-approved, so their first Google sign-in gets straight in", async () => {
    const email = unique("fresh.hire");
    // Typed with capitals and spaces: stored as the lower-case address.
    const added = await addUser(`  ${email.toUpperCase()}  `, "rep");
    expect(added).toMatchObject({ email: email.toLowerCase(), role: "rep", status: "approved", lastSignInAt: null });
    expect(await row(added.id)).toMatchObject({ approvedBy: admin.id });
    const [event] = await eventsFor(email.toLowerCase());
    expect(event).toMatchObject({ action: "added", details: { role: "rep" } });

    const signIn = await findOrCreateUserFromGoogle(
      db(),
      { email: email.toLowerCase(), email_verified: true, hd: "properlypr.com", name: "Fresh Hire" },
      { initialAdminEmails: parseAdminEmails("") },
    );
    expect(signIn).toMatchObject({ ok: true, created: false, user: { id: added.id, status: "approved", name: "Fresh Hire" } });
    expect(signIn.ok && signIn.user.lastSignInAt).toBeInstanceOf(Date);
  });

  it("adds an admin", async () => {
    const added = await addUser(unique("new.admin"), "admin");
    expect(added).toMatchObject({ role: "admin", status: "approved" });
  });

  it.each([
    ["a gmail.com address", "someone@gmail.com"],
    ["a googlemail.com address", "someone@googlemail.com"],
    ["a look-alike domain", "someone@properlypr.com.evil.com"],
    ["a domain that ends the same way", "someone@notproperlypr.com"],
    ["a subdomain", "someone@mail.properlypr.com"],
    ["a different top-level domain", "someone@properlypr.co"],
    ["properlypr.com before the @", "properlypr.com@gmail.com"],
    ["two @ signs", "a@properlypr.com@gmail.com"],
  ])("refuses %s with the sign-in message and creates nothing", async (_label, email) => {
    const before = await db().execute<{ n: number }>(sql`select count(*)::int as n from users`);
    await expect(addUser(email, "rep")).rejects.toThrow(DOMAIN_REFUSED_MESSAGE);
    const after = await db().execute<{ n: number }>(sql`select count(*)::int as n from users`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("refuses an empty address and people who already have access or are disabled", async () => {
    await expect(addUser("   ", "rep")).rejects.toBeInstanceOf(InvalidInputError);
    await expect(addUser(rep.email, "rep")).rejects.toThrow("already has access");
    const off = await makeUser(unique("off"), { status: "disabled" });
    await expect(addUser(off.email, "rep")).rejects.toThrow("Re-enable them");
  });

  it("approves someone already waiting, with the chosen role", async () => {
    const waiting = await makeUser(unique("queued"), { status: "pending" });
    const added = await addUser(waiting.email, "admin");
    expect(added).toMatchObject({ id: waiting.id, status: "approved", role: "admin" });
  });

  it("the database refuses a non-properlypr.com user even if code skipped the check", async () => {
    await expect(db().insert(users).values({ email: "someone@gmail.com" })).rejects.toThrow();
  });
});

describe("can assign reps (permission)", () => {
  async function unassignedLead(name: string) {
    const [org] = await db().insert(organizations).values({ name }).returning();
    const [lead] = await db().insert(leads).values({ organizationId: org.id }).returning();
    return lead;
  }

  it("a rep without it can't assign; with it they can, on the leads they can see", async () => {
    const assigner = await makeUser(unique("assigner"), { name: "Asha" });
    const teammate = await makeUser(unique("teammate"), { name: "Tom" });
    const lead = await unassignedLead("Permission Org");

    signedInAs(assigner);
    await expect(assignRep([lead.id], teammate.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await getLead(lead.id)).canAssign).toBe(false);

    signedInAs(admin);
    await setCanAssignReps(assigner.id, true);

    signedInAs(assigner);
    expect((await getLead(lead.id)).canAssign).toBe(true);
    const [assigned] = await assignRep([lead.id], assigner.id);
    expect(assigned.assignedRepId).toBe(assigner.id);
    const [handedOn] = await assignRep([lead.id], teammate.id);
    expect(handedOn.assignedRepId).toBe(teammate.id);

    // Tom's lead is out of Asha's reach now: the permission doesn't widen what she can see.
    await expect(assignRep([lead.id], assigner.id)).rejects.toBeInstanceOf(ForbiddenError);

    signedInAs(admin);
    await setCanAssignReps(assigner.id, false);
    signedInAs(assigner);
    const other = await unassignedLead("Permission Org 2");
    await expect(assignRep([other.id], assigner.id)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("sign-in records the last sign-in", () => {
  it("sets lastSignInAt on every accepted sign-in, but not for a disabled account", async () => {
    const claims = (email: string) => ({ email, email_verified: true, hd: "properlypr.com" });
    const options = { initialAdminEmails: parseAdminEmails(""), now: new Date("2026-12-19T14:00:00Z") };
    const email = unique("signer");
    const first = await findOrCreateUserFromGoogle(db(), claims(email), options);
    expect(first.ok && first.user.lastSignInAt?.toISOString()).toBe("2026-12-19T14:00:00.000Z");
    const later = await findOrCreateUserFromGoogle(db(), claims(email), { ...options, now: new Date("2026-12-20T09:30:00Z") });
    expect(later.ok && later.user.lastSignInAt?.toISOString()).toBe("2026-12-20T09:30:00.000Z");

    const off = await makeUser(unique("blocked"), { status: "disabled" });
    const refused = await findOrCreateUserFromGoogle(db(), claims(off.email), options);
    expect(refused.ok && refused.user.lastSignInAt).toBeNull();
  });
});

describe("live updates and the page", () => {
  it("publishes the new pending count; admins and the changed person hear it, other reps don't", async () => {
    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      const person = await makeUser(unique("live"), { status: "pending" });
      const before = await getPendingUserCount();
      await approveUser(person.id, "rep");
      const event = events.at(-1)!;
      expect(event).toMatchObject({ type: "users.changed", pendingCount: before - 1, subjectId: person.id });

      expect(eventForViewer(event, { id: admin.id, role: "admin" })).toMatchObject({
        type: "users.changed",
        pendingCount: before - 1,
        subjectId: person.id,
        you: false,
      });
      expect(eventForViewer(event, { id: person.id, role: "rep" })).toMatchObject({
        pendingCount: null,
        subjectId: null,
        you: true,
      });
      expect(eventForViewer(event, { id: rep.id, role: "rep" })).toBeNull();
    } finally {
      stop();
    }
  });

  it("a new sign-up raises the admins' pending count live; a repeat sign-in doesn't", async () => {
    const { buildAuthConfig } = await import("@/server/auth-config");
    const config = buildAuthConfig({ env: { INITIAL_ADMIN_EMAILS: "" }, getDb: async () => db() });
    const email = unique("signup");
    const signIn = () =>
      config.callbacks!.signIn!({
        account: { provider: "google", type: "oidc", providerAccountId: "x" },
        profile: { email, email_verified: true, hd: "properlypr.com" },
        user: { email },
      } as Parameters<NonNullable<NonNullable<typeof config.callbacks>["signIn"]>>[0]);
    const events: WorkspaceEvent[] = [];
    const stop = subscribeToEvents((e) => events.push(e));
    try {
      expect(await signIn()).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "users.changed", pendingCount: await getPendingUserCount() });
      expect(await signIn()).toBe(true);
      expect(events).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("lists pending people oldest first, the team, and a readable history", async () => {
    const person = await makeUser(unique("history"), { name: "Hal History", status: "pending" });
    await approveUser(person.id, "admin");
    const overview = await getUsersOverview();
    expect(overview.pending.every((u) => u.status === "pending")).toBe(true);
    const createdAts = overview.pending.map((u) => u.createdAt);
    expect([...createdAts].sort()).toEqual(createdAts);
    expect(overview.team.find((u) => u.id === admin.id)?.isYou).toBe(true);
    expect(overview.team.some((u) => u.status === "pending")).toBe(false);
    expect(describeUserEvent(overview.history[0])).toBe("Ada Admin approved Hal History as an admin.");
  });
});
