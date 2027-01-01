import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import {
  importBatches,
  leadStatusHistory,
  leads,
  organizations,
  reviewItems,
  userEmails,
  userEvents,
  users,
  type User,
} from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import type {
  AddEmailResult,
  AdminUserRow,
  MergeCandidate,
  MergeOutcome,
  UserEventEntry,
  UsersOverview,
  UserRole,
} from "@/lib/user-types";
import { requireAdmin, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import { ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { publishUsersChanged } from "./events";
import { displayName } from "./leads";
import { DOMAIN_REFUSED_MESSAGE, isAllowedEmail, normaliseEmail } from "./sign-in-policy";
import { mergeUserRowsInTx, ownedBy } from "./user-merge";
import { cleanReason, refuseUserChange, type UserChange } from "./user-rules";
import { countPendingUsers, findUserByAnyEmail } from "./users";

/**
 * Settings → Users (unit 1.3): approve or reject sign-ups, add people ahead of
 * time, change roles and the "can assign reps" permission, disable, re-enable
 * and remove accounts, and the history of all of it.
 *
 * Every exported function starts with `requireAdmin()` (src/server/auth.ts):
 * signed-out, pending and disabled people are redirected and an approved rep
 * gets `ForbiddenError`. Each change runs in one transaction that
 *  - locks the approved admins' rows and re-checks that the caller is still
 *    one of them (an admin demoted a moment ago can't act on a stale check),
 *  - locks the account being changed,
 *  - applies the safety rails in user-rules.ts (no acting on yourself, never
 *    zero admins),
 *  - writes one `user_events` row.
 * After the commit it publishes `users.changed` on the live-update bus, so
 * admins' pending badges and the changed person's open screens update at once.
 *
 * Role and status are read from `users` on every request (docs/architecture.md,
 * "Sessions"), so a change here takes effect on that person's next request.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

const GONE = "That person is no longer in the team list. Reload the page to see the latest.";
const HISTORY_LIMIT = 30;

function isRole(value: unknown): value is UserRole {
  return value === "admin" || value === "rep";
}

function nameOf(user: { name: string | null; email: string }): string {
  return displayName(user) ?? user.email;
}

function toRow(user: User, viewerId: string, extraEmails: string[] = []): AdminUserRow {
  return {
    id: user.id,
    email: user.email,
    extraEmails,
    name: nameOf(user),
    image: user.image,
    role: user.role,
    status: user.status,
    canAssignReps: user.canAssignReps,
    lastSignInAt: user.lastSignInAt ? user.lastSignInAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
    disabledReason: user.disabledReason,
    isYou: user.id === viewerId,
  };
}

/** Each person's extra sign-in emails, A–Z (unit 3.31). */
async function extraEmailsOf(db: Database | Tx, userIds: string[]): Promise<Map<string, string[]>> {
  const byUser = new Map<string, string[]>();
  if (userIds.length === 0) return byUser;
  const rows = await db
    .select({ userId: userEmails.userId, email: userEmails.email })
    .from(userEmails)
    .where(inArray(userEmails.userId, userIds))
    .orderBy(asc(userEmails.email));
  for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.email]);
  return byUser;
}

/** One person's row for the page, with their extra emails as they are now. */
async function rowOf(db: Database | Tx, user: User, viewerId: string): Promise<AdminUserRow> {
  return toRow(user, viewerId, (await extraEmailsOf(db, [user.id])).get(user.id) ?? []);
}

const actors = alias(users, "actors");
const subjects = alias(users, "subjects");

/** Everything the Users page shows: who is waiting, the team and the recent history. */
export async function getUsersOverview(): Promise<UsersOverview> {
  const viewer = await requireAdmin();
  const db = await getDb();
  const [all, history] = await Promise.all([
    db.select().from(users).orderBy(asc(sql`lower(coalesce(${users.name}, ${users.email}))`), asc(users.email)),
    db
      .select({
        id: userEvents.id,
        action: userEvents.action,
        details: userEvents.details,
        createdAt: userEvents.createdAt,
        subjectEmail: userEvents.subjectEmail,
        subjectName: subjects.name,
        actorName: actors.name,
        actorEmail: actors.email,
      })
      .from(userEvents)
      .leftJoin(actors, eq(userEvents.actorId, actors.id))
      .leftJoin(subjects, eq(userEvents.subjectId, subjects.id))
      .orderBy(desc(userEvents.createdAt), desc(userEvents.id))
      .limit(HISTORY_LIMIT),
  ]);

  const extras = await extraEmailsOf(db, all.map((u) => u.id));
  const row = (u: User) => toRow(u, viewer.id, extras.get(u.id) ?? []);
  return {
    // Oldest sign-up first: whoever has waited longest is at the top.
    pending: all
      .filter((u) => u.status === "pending")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(row),
    team: all.filter((u) => u.status !== "pending").map(row),
    history: history.map(
      (h): UserEventEntry => ({
        id: h.id,
        action: h.action,
        actorName: h.actorEmail ? nameOf({ name: h.actorName, email: h.actorEmail }) : null,
        subjectName: nameOf({ name: h.subjectName, email: h.subjectEmail }),
        details: h.details ?? null,
        at: h.createdAt.toISOString(),
      }),
    ),
  };
}

/** The number of people waiting for approval (Today's notice for admins). */
export async function getPendingUserCount(): Promise<number> {
  await requireAdmin();
  return countPendingUsers(await getDb());
}

interface Locked {
  subject: User;
  /** Approved admins right now, the subject included if they are one. */
  approvedAdmins: number;
}

/**
 * Runs `work` in a transaction with the approved admins and the subject
 * locked, after re-checking that `actor` is still an approved admin. Then
 * tells open screens that users changed.
 */
async function changeUser<T>(
  actor: CurrentUser,
  userId: string,
  work: (tx: Tx, locked: Locked) => Promise<T>,
): Promise<T> {
  if (typeof userId !== "string" || !isUuid(userId)) throw new NotFoundError(GONE);
  const db = await getDb();
  const result = await db.transaction(async (tx) => {
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.status, "approved")))
      .orderBy(asc(users.id))
      .for("update");
    if (!admins.some((a) => a.id === actor.id)) throw new ForbiddenError();
    const [subject] = await tx.select().from(users).where(eq(users.id, userId)).for("update").limit(1);
    if (!subject) throw new NotFoundError(GONE);
    return work(tx, { subject, approvedAdmins: admins.length });
  });
  await announce(db, userId);
  return result;
}

async function announce(db: Database, subjectId: string | null) {
  publishUsersChanged({ pendingCount: await countPendingUsers(db), subjectId });
}

function guard(actor: CurrentUser, { subject, approvedAdmins }: Locked, change: UserChange) {
  const refusal = refuseUserChange(actor, subject, change, approvedAdmins);
  if (refusal) throw new InvalidInputError(refusal);
}

/**
 * Writes the Users page's `user_events` row and, beside it (unit 6.3, done
 * rule platform.md 7), the audit log's `user.<action>` row with what
 * changed, in the same transaction. `user_events` stays: the Users page's
 * history reads it.
 */
async function record(
  tx: Tx,
  actor: CurrentUser,
  subject: Pick<User, "id" | "email"> & Partial<Pick<User, "name">>,
  // Batch 6 merge: 6.4's `data_export` is written by src/server/data-export.ts (with its own `export.full_*` audit row), never here.
  action: Exclude<(typeof userEvents.$inferInsert)["action"], "data_export">,
  details: Record<string, unknown> | null = null,
  {
    subjectGone = false,
    before = null,
    after = null,
  }: { subjectGone?: boolean; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null } = {},
) {
  await tx.insert(userEvents).values({
    actorId: actor.id,
    subjectId: subjectGone ? null : subject.id,
    subjectEmail: subject.email,
    action,
    details,
  });
  await audit(tx, {
    actor,
    action: `user.${action}` as const,
    target: { type: "user", id: subject.id, label: subject.name?.trim() ? `${subject.name.trim()} (${subject.email})` : subject.email },
    before,
    after,
    details,
  });
}

function reasonOrThrow(reason: unknown): string | null {
  try {
    return cleanReason(reason);
  } catch (error) {
    throw new InvalidInputError((error as Error).message);
  }
}

/** Lets a pending person in, as a rep or an admin. */
export async function approveUser(userId: string, role: UserRole): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  if (!isRole(role)) throw new InvalidInputError("Choose Rep or Admin.");
  return changeUser(actor, userId, async (tx, { subject }) => {
    if (subject.status !== "pending") {
      throw new InvalidInputError(`${nameOf(subject)} isn't waiting for approval any more.`);
    }
    const now = new Date();
    const [updated] = await tx
      .update(users)
      .set({ status: "approved", role, approvedBy: actor.id, approvedAt: now, disabledReason: null, updatedAt: now })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "approved", { role }, { before: { status: subject.status, role: subject.role }, after: { status: "approved", role } });
    return rowOf(tx, updated, actor.id);
  });
}

/**
 * Turns down a sign-up. The account is disabled with the reason, not
 * deleted: a pending person has no activity to lose, but deleting the row
 * would put them straight back in the queue the next time they sign in.
 * Disabled, they see "Your account has been disabled" instead, and an admin
 * can still re-enable (or remove) them from the team list.
 */
export async function rejectUser(userId: string, reason?: string | null): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  const why = reasonOrThrow(reason);
  return changeUser(actor, userId, async (tx, { subject }) => {
    if (subject.status !== "pending") {
      throw new InvalidInputError(`${nameOf(subject)} isn't waiting for approval any more.`);
    }
    const [updated] = await tx
      .update(users)
      .set({ status: "disabled", disabledReason: why, updatedAt: new Date() })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "rejected", why ? { reason: why } : null, { before: { status: subject.status }, after: { status: updated.status, disabledReason: why } });
    return rowOf(tx, updated, actor.id);
  });
}

/** Rep ↔ admin. Never yourself, never the last approved admin. */
export async function changeUserRole(userId: string, role: UserRole): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  if (!isRole(role)) throw new InvalidInputError("Choose Rep or Admin.");
  return changeUser(actor, userId, async (tx, locked) => {
    const { subject } = locked;
    if (subject.status === "pending") {
      throw new InvalidInputError(`Approve ${nameOf(subject)} first; you can choose their role there.`);
    }
    if (subject.role === role) return rowOf(tx, subject, actor.id);
    // Promoting can't hit a rail (an admin is never a rep); demoting can.
    if (role === "rep") guard(actor, locked, "demote");
    const [updated] = await tx
      .update(users)
      .set({ role, updatedAt: new Date() })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "role_changed", { from: subject.role, to: role }, { before: { role: subject.role }, after: { role } });
    return rowOf(tx, updated, actor.id);
  });
}

/** Grants or takes away a rep's permission to use the Assign-rep actions. */
export async function setCanAssignReps(userId: string, allowed: boolean): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  if (typeof allowed !== "boolean") throw new InvalidInputError("Choose whether they may assign reps.");
  return changeUser(actor, userId, async (tx, { subject }) => {
    if (subject.canAssignReps === allowed) return rowOf(tx, subject, actor.id);
    const [updated] = await tx
      .update(users)
      .set({ canAssignReps: allowed, updatedAt: new Date() })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "permission_changed", { canAssignReps: allowed }, { before: { canAssignReps: subject.canAssignReps }, after: { canAssignReps: allowed } });
    return rowOf(tx, updated, actor.id);
  });
}

/**
 * Stops someone using the CRM. Their next request signs them out with a
 * message (they are refused at sign-in too), and their open screens are told
 * at once over the live stream. Their leads and history stay as they are.
 */
export async function disableUser(userId: string, reason?: string | null): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  const why = reasonOrThrow(reason);
  return changeUser(actor, userId, async (tx, locked) => {
    const { subject } = locked;
    if (subject.status === "pending") {
      throw new InvalidInputError(`${nameOf(subject)} is waiting for approval; use Reject instead.`);
    }
    if (subject.status === "disabled") return rowOf(tx, subject, actor.id);
    guard(actor, locked, "disable");
    const [updated] = await tx
      .update(users)
      .set({ status: "disabled", disabledReason: why, updatedAt: new Date() })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "disabled", why ? { reason: why } : null, { before: { status: subject.status }, after: { status: "disabled", disabledReason: why } });
    return rowOf(tx, updated, actor.id);
  });
}

/** Lets a disabled (or rejected) person back in, with the role they had. */
export async function enableUser(userId: string): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  return changeUser(actor, userId, async (tx, { subject }) => {
    if (subject.status !== "disabled") return rowOf(tx, subject, actor.id);
    const now = new Date();
    const [updated] = await tx
      .update(users)
      .set({
        status: "approved",
        disabledReason: null,
        // Someone rejected while pending was never approved before.
        approvedBy: subject.approvedAt ? subject.approvedBy : actor.id,
        approvedAt: subject.approvedAt ?? now,
        updatedAt: now,
      })
      .where(eq(users.id, subject.id))
      .returning();
    await record(tx, actor, subject, "enabled", null, { before: { status: subject.status, disabledReason: subject.disabledReason }, after: { status: "approved", disabledReason: null } });
    return rowOf(tx, updated, actor.id);
  });
}

/** Whether anything in the CRM points at this person, so removing them would lose it. */
async function activityOf(tx: Tx, userId: string): Promise<number> {
  const counts = await Promise.all([
    tx.select({ n: count() }).from(leadStatusHistory).where(eq(leadStatusHistory.changedById, userId)),
    tx.select({ n: count() }).from(leads).where(eq(leads.assignedRepId, userId)),
    tx.select({ n: count() }).from(organizations).where(eq(organizations.assignedRepId, userId)),
    // Who moved an organization to Trash (unit 1.7): a rep may restore only their own.
    tx.select({ n: count() }).from(organizations).where(eq(organizations.deletedById, userId)),
    tx.select({ n: count() }).from(importBatches).where(eq(importBatches.uploadedById, userId)),
    tx.select({ n: count() }).from(reviewItems).where(eq(reviewItems.resolvedById, userId)),
    tx.select({ n: count() }).from(userEvents).where(eq(userEvents.actorId, userId)),
  ]);
  return counts.reduce((sum, [row]) => sum + (row?.n ?? 0), 0);
}

/**
 * Deletes an account that has no activity: someone added by mistake, a
 * mistyped address, a sign-up that should never have happened. Anyone with
 * activity (leads assigned to them, timeline entries, imports, admin actions)
 * is refused with a pointer to Disable, which keeps their name on their
 * history. The history of the account itself stays, by email.
 */
export async function removeUser(userId: string): Promise<{ id: string; email: string }> {
  const actor = await requireAdmin();
  return changeUser(actor, userId, async (tx, locked) => {
    const { subject } = locked;
    guard(actor, locked, "remove");
    if ((await activityOf(tx, subject.id)) > 0) {
      throw new InvalidInputError(
        `${nameOf(subject)} has activity in the CRM (leads, timeline entries or admin actions). Disable them instead: that keeps their name on their history and stops them signing in.`,
      );
    }
    // Unit 6.3: a permanent delete keeps the whole row as `before` (no secrets are stored on users).
    await record(tx, actor, subject, "removed", { role: subject.role, status: subject.status }, { subjectGone: true, before: { ...subject } });
    await tx.delete(users).where(eq(users.id, subject.id));
    return { id: subject.id, email: subject.email };
  });
}

/**
 * Adds someone before they first sign in, already approved with the chosen
 * role, so they get straight in on their first Google sign-in. Only
 * properlypr.com addresses (done rule 1): the same check sign-in uses
 * (`isAllowedEmail` in sign-in-policy.ts), and the database CHECK refuses
 * anything else as well. Sign-in still requires a verified properlypr.com
 * Google Workspace account; adding an address only skips the approval queue.
 *
 * Someone already waiting for approval is approved with the chosen role.
 */
export async function addUser(email: string, role: UserRole): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  if (!isRole(role)) throw new InvalidInputError("Choose Rep or Admin.");
  const address = normaliseEmail(email);
  if (!address) throw new InvalidInputError("Enter their properlypr.com email address.");
  if (!isAllowedEmail(address)) throw new InvalidInputError(DOMAIN_REFUSED_MESSAGE);

  const db = await getDb();
  // Unit 3.31: an address that is someone's extra sign-in email already has their access.
  const existing = await findUserByAnyEmail(db, address);
  if (existing && existing.email !== address) {
    throw new InvalidInputError(`${address} is already one of ${nameOf(existing)}'s sign-in emails.`);
  }
  if (existing?.status === "pending") return approveUser(existing.id, role);
  if (existing?.status === "approved") throw new InvalidInputError(`${address} already has access.`);
  if (existing?.status === "disabled") {
    throw new InvalidInputError(`${address} is disabled. Re-enable them from the team list instead.`);
  }

  const result = await db.transaction(async (tx) => {
    const [stillAdmin] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, actor.id), eq(users.role, "admin"), eq(users.status, "approved")))
      .for("update")
      .limit(1);
    if (!stillAdmin) throw new ForbiddenError();
    const now = new Date();
    const [created] = await tx
      .insert(users)
      .values({ email: address, role, status: "approved", approvedBy: actor.id, approvedAt: now })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!created) throw new InvalidInputError(`${address} was just added by someone else.`);
    await record(tx, actor, created, "added", { role }, { after: { email: created.email, role, status: created.status } });
    return rowOf(tx, created, actor.id);
  });
  await announce(db, result.id);
  return result;
}

// --- Unit 3.31: extra sign-in emails and merging accounts ---------------------
//
// Done rules docs/done/user-emails.md. An admin adds or removes a person's
// extra @properlypr.com sign-in emails on Settings → Users; nobody changes
// their own (rule 3: "a person cannot add one for themselves", and the same
// rail as every other change here: "Another admin can change your account").
// When the address being added already has its own account, the admin is
// offered "Merge that account into this one" (`mergeUserInto`).

function cleanEmail(email: unknown): string {
  const address = normaliseEmail(email);
  if (!address) throw new InvalidInputError("Enter a properlypr.com email address.");
  // Done rule 1: the same check sign-in uses; the database CHECK refuses anything else too.
  if (!isAllowedEmail(address)) throw new InvalidInputError(DOMAIN_REFUSED_MESSAGE);
  return address;
}

function notYourself(actor: CurrentUser, subject: Pick<User, "id">) {
  if (subject.id === actor.id) {
    throw new InvalidInputError("You can't change your own sign-in emails. Ask another admin.");
  }
}

async function candidateOf(db: Database | Tx, other: User): Promise<MergeCandidate> {
  const [extras, owns] = await Promise.all([extraEmailsOf(db, [other.id]), ownedBy(db, other.id)]);
  return {
    id: other.id,
    name: nameOf(other),
    email: other.email,
    extraEmails: extras.get(other.id) ?? [],
    role: other.role,
    status: other.status,
    owns,
  };
}

/**
 * Adds an extra sign-in email to a person on the team. When the address is
 * already another account's (its primary or extra email), nothing is added
 * and that account comes back (`kind: "taken"`) so the page can offer the merge.
 */
export async function addUserEmail(userId: string, email: string): Promise<AddEmailResult> {
  const actor = await requireAdmin();
  const address = cleanEmail(email);
  const result = await changeUser(actor, userId, async (tx, { subject }): Promise<{ added: AdminUserRow } | { owner: User }> => {
    notYourself(actor, subject);
    if (subject.status === "pending") {
      throw new InvalidInputError(`Approve ${nameOf(subject)} first; then you can add their other emails.`);
    }
    // One lock for every change to who owns which address, so two admins can't hand one address to two people.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:user-emails'))`);
    const owner = await findUserByAnyEmail(tx, address);
    if (owner?.id === subject.id) {
      throw new InvalidInputError(`${address} is already one of ${nameOf(subject)}'s sign-in emails.`);
    }
    // Your own address: the merge would be refused (nobody merges their own account), so don't offer it.
    if (owner?.id === actor.id) {
      throw new InvalidInputError(`${address} is your own sign-in email, so it can't be added to ${nameOf(subject)}.`);
    }
    if (owner) return { owner };
    await tx.insert(userEmails).values({ userId: subject.id, email: address, addedById: actor.id });
    await record(tx, actor, subject, "email_added", { email: address }, { after: { email: address } });
    return { added: await rowOf(tx, subject, actor.id) };
  });
  if ("added" in result) return { kind: "added", user: result.added, email: address };
  return { kind: "taken", email: address, other: await candidateOf(await getDb(), result.owner) };
}

/** Removes one of a person's extra sign-in emails. Never their primary email, never their last. */
export async function removeUserEmail(userId: string, email: string): Promise<AdminUserRow> {
  const actor = await requireAdmin();
  const address = normaliseEmail(email);
  if (!address) throw new InvalidInputError("Choose the email to remove.");
  return changeUser(actor, userId, async (tx, { subject }) => {
    notYourself(actor, subject);
    if (address === subject.email) {
      throw new InvalidInputError(`${address} is ${nameOf(subject)}'s main email, so it stays. Only extra emails can be removed.`);
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:user-emails'))`);
    const extras = (await extraEmailsOf(tx, [subject.id])).get(subject.id) ?? [];
    if (!extras.includes(address)) {
      throw new InvalidInputError(`${address} isn't one of ${nameOf(subject)}'s sign-in emails any more. Reload the page to see the latest.`);
    }
    // Their primary email always stays (refused above), so removing an extra one never leaves them without one.
    await tx.delete(userEmails).where(and(eq(userEmails.userId, subject.id), eq(userEmails.email, address)));
    await record(tx, actor, subject, "email_removed", { email: address }, { before: { email: address } });
    return rowOf(tx, subject, actor.id);
  });
}

/**
 * Merges the account `mergeId` into `keepId` (done rule user-emails.md 1):
 * everything the merged account owns moves to the kept one (every reference
 * to it in the database, src/server/user-merge.ts), the kept account keeps its
 * role, status and permissions, the merged account's emails become the kept
 * account's extra sign-in emails, the history records it, and the empty
 * account is deleted. Its open sessions end on their next request (the row is
 * gone); signing in again with its email lands on the kept account.
 *
 * Refused for the admin's own account on either side (another admin does it),
 * and for the same account twice.
 */
export async function mergeUserInto(keepId: string, mergeId: string): Promise<MergeOutcome> {
  const actor = await requireAdmin();
  if (typeof keepId !== "string" || !isUuid(keepId) || typeof mergeId !== "string" || !isUuid(mergeId)) {
    throw new NotFoundError(GONE);
  }
  if (keepId === mergeId) throw new InvalidInputError("That is the same account.");
  if (keepId === actor.id || mergeId === actor.id) {
    throw new InvalidInputError("You can't merge your own account. Ask another admin to do it.");
  }
  const db = await getDb();
  const outcome = await db.transaction(async (tx) => {
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.status, "approved")))
      .orderBy(asc(users.id))
      .for("update");
    if (!admins.some((a) => a.id === actor.id)) throw new ForbiddenError();
    // Both rows, in id order like the admins above, so two merges can't deadlock.
    const both = await tx
      .select()
      .from(users)
      .where(inArray(users.id, [keepId, mergeId]))
      .orderBy(asc(users.id))
      .for("update");
    const keep = both.find((u) => u.id === keepId);
    const merge = both.find((u) => u.id === mergeId);
    if (!keep || !merge) throw new NotFoundError(GONE);
    if (keep.status === "pending") {
      throw new InvalidInputError(`Approve ${nameOf(keep)} first, or merge the other way round.`);
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:user-emails'))`);
    const result = await mergeUserRowsInTx(tx, { keep, merge, actorId: actor.id });
    await record(tx, actor, keep, "merged", {
      mergedEmail: merge.email,
      mergedName: merge.name,
      mergedRole: merge.role,
      mergedStatus: merge.status,
      addedEmails: result.addedEmails,
      moved: result.moved,
    });
    // Unit 6.3: a merge writes a row on both records; the merged account's row was deleted, so it keeps
    // the whole row as `before`.
    await audit(tx, {
      actor,
      action: "user.merged",
      target: { type: "user", id: merge.id, label: merge.name?.trim() ? `${merge.name.trim()} (${merge.email})` : merge.email },
      before: { ...merge },
      after: null,
      details: { mergedInto: keep.id, mergedIntoEmail: keep.email, addedEmails: result.addedEmails, moved: result.moved },
    });
    const [updated] = await tx.select().from(users).where(eq(users.id, keep.id)).limit(1);
    return { user: await rowOf(tx, updated, actor.id), mergedEmail: merge.email, addedEmails: result.addedEmails };
  });
  // The merged account's open screens hear that it changed (it is gone: they sign out).
  await announce(db, mergeId);
  await announce(db, keepId);
  return outcome;
}
