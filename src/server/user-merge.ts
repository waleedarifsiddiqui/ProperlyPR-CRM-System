import { eq, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import {
  calendarConnections,
  instantlyCampaignReps,
  receivedEmailReads,
  userEmails,
  users,
  type User,
} from "@/db/schema";
import { calendarTokenContext } from "./calendar-connect";
import { decryptToken, encryptToken } from "./token-crypto";

/**
 * Unit 3.31 (docs/done/user-emails.md rule 1): merging one user row into
 * another, so one person who had two accounts (one per Google account) ends
 * up with one, signing in with both emails. Called by `mergeUserInto` in
 * src/server/user-admin.ts, which checks the admin, locks both rows and
 * records the history; this module only moves the data, inside that
 * transaction.
 *
 * Everything the merged row owns moves to the kept row: every column in the
 * database with a foreign key to `users.id` (leads and organizations assigned,
 * tasks, meetings, notifications, timeline rows, calls, emails sent, imports,
 * settings changed, the user history, extra sign-in emails, …). The columns
 * are read from Postgres's own catalog at merge time, so a table added later
 * is covered without changing this file. Three tables allow one row per
 * person and are settled first, so nothing is duplicated:
 *  - `instantly_campaign_reps` (one per campaign and person) and
 *    `received_email_reads` (one per email and person): the merged row's copy
 *    is dropped where the kept row already has one;
 *  - `notifications` overdue digests (one per admin, rep and day): the same;
 *  - `calendar_connections` (one per person): the kept row's connection wins;
 *    when only the merged row had one, its tokens are re-encrypted for the
 *    kept row (they are bound to the person's id) and it moves.
 * Then the kept row takes what it lacks from the merged one (name, picture,
 * phone, board pins), its latest sign-in becomes the later of the two, the
 * merged row is deleted, and its email becomes one of the kept row's extra
 * sign-in emails. Role, status, approval and "can assign reps" stay the kept
 * row's.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Rows moved, by `table.column`, for the history entry. Only non-zero counts. */
export type MergeCounts = Record<string, number>;

export interface MergeResult {
  /** The emails that now sign in as the kept row too (the merged row's primary and extra emails). */
  addedEmails: string[];
  moved: MergeCounts;
  /** What happened to a calendar connection the merged row had. */
  calendar: "none" | "moved" | "dropped";
}

/** Every column that references `users.id`, from the catalog (schema `public`). */
async function userReferences(tx: Tx): Promise<{ table: string; column: string }[]> {
  const result = await tx.execute<{ table: string; column: string }>(sql`
    select cls.relname as "table", att.attname as "column"
    from pg_constraint con
    join pg_class cls on cls.oid = con.conrelid
    join pg_namespace ns on ns.oid = cls.relnamespace
    join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any(con.conkey)
    where con.contype = 'f'
      and con.confrelid = 'public.users'::regclass
      and ns.nspname = 'public'
    order by cls.relname, att.attname
  `);
  return result.rows;
}

/** Drops the merged row's copies that would collide with the kept row's on the one-per-person tables. */
async function settleOnePerPerson(tx: Tx, keepId: string, mergeId: string): Promise<void> {
  await tx.execute(sql`
    delete from ${instantlyCampaignReps} m
    where m.user_id = ${mergeId}
      and exists (select 1 from ${instantlyCampaignReps} k where k.user_id = ${keepId} and k.campaign_id = m.campaign_id)
  `);
  await tx.execute(sql`
    delete from ${receivedEmailReads} m
    where m.user_id = ${mergeId}
      and exists (select 1 from ${receivedEmailReads} k where k.user_id = ${keepId} and k.received_email_id = m.received_email_id)
  `);
  // Overdue digests: one per (user_id, subject_user_id, for_day). Once the
  // merged id reads as the kept one, keep one row per key: a row without the
  // merged id wins, otherwise the lowest id.
  await tx.execute(sql`
    with mapped as (
      select id,
        (user_id = ${mergeId} or subject_user_id = ${mergeId}) as touched,
        case when user_id = ${mergeId} then ${keepId}::uuid else user_id end as u,
        case when subject_user_id = ${mergeId} then ${keepId}::uuid else subject_user_id end as s,
        for_day
      from notifications
      where kind = 'overdue_digest' and (user_id in (${keepId}, ${mergeId}) or subject_user_id in (${keepId}, ${mergeId}))
    )
    delete from notifications n
    using mapped a
    where n.id = a.id and a.touched
      and exists (
        select 1 from mapped b
        where b.id <> a.id and b.u = a.u and b.s = a.s and b.for_day = a.for_day
          and (not b.touched or b.id < a.id)
      )
  `);
}

/** The merged row's calendar connection: moved (re-encrypted) when the kept row has none, else dropped. */
async function settleCalendar(tx: Tx, keepId: string, mergeId: string): Promise<MergeResult["calendar"]> {
  const [theirs] = await tx.select().from(calendarConnections).where(eq(calendarConnections.userId, mergeId)).limit(1);
  if (!theirs) return "none";
  const [ours] = await tx
    .select({ id: calendarConnections.id })
    .from(calendarConnections)
    .where(eq(calendarConnections.userId, keepId))
    .limit(1);
  if (!ours) {
    try {
      const from = calendarTokenContext(mergeId);
      const to = calendarTokenContext(keepId);
      const refresh = encryptToken(decryptToken(theirs.refreshTokenEnc, from), to);
      const access = theirs.accessTokenEnc ? encryptToken(decryptToken(theirs.accessTokenEnc, from), to) : null;
      await tx
        .update(calendarConnections)
        .set({ userId: keepId, refreshTokenEnc: refresh, accessTokenEnc: access, updatedAt: new Date() })
        .where(eq(calendarConnections.id, theirs.id));
      return "moved";
    } catch {
      // The server's key can't read it any more: the person connects again on Settings.
    }
  }
  await tx.delete(calendarConnections).where(eq(calendarConnections.id, theirs.id));
  return "dropped";
}

/**
 * Moves everything `merge` owns to `keep` and deletes `merge`. Both rows must
 * already be locked by the caller's transaction. `actorId` is recorded as
 * who added the merged emails.
 */
export async function mergeUserRowsInTx(
  tx: Tx,
  { keep, merge, actorId }: { keep: User; merge: User; actorId: string },
): Promise<MergeResult> {
  if (keep.id === merge.id) throw new Error("mergeUserRowsInTx: the same row twice");
  const theirExtra = await tx.select({ email: userEmails.email }).from(userEmails).where(eq(userEmails.userId, merge.id));

  await settleOnePerPerson(tx, keep.id, merge.id);
  const calendar = await settleCalendar(tx, keep.id, merge.id);

  const moved: MergeCounts = {};
  for (const ref of await userReferences(tx)) {
    // Identifiers come from the catalog, quoted by sql.identifier; the ids are parameters.
    const result = await tx.execute<{ n: number }>(sql`
      with changed as (
        update ${sql.identifier(ref.table)} set ${sql.identifier(ref.column)} = ${keep.id}
        where ${sql.identifier(ref.column)} = ${merge.id}
        returning 1
      )
      select count(*)::int as n from changed
    `);
    const n = Number(result.rows[0]?.n ?? 0);
    if (n > 0) moved[`${ref.table}.${ref.column}`] = n;
  }

  const later = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : (a ?? b));
  await tx
    .update(users)
    .set({
      name: keep.name ?? merge.name,
      image: keep.image ?? merge.image,
      phone: keep.phone ?? merge.phone,
      boardPinnedStatuses: keep.boardPinnedStatuses ?? merge.boardPinnedStatuses,
      lastSignInAt: later(keep.lastSignInAt, merge.lastSignInAt),
      tasksSeenAt: later(keep.tasksSeenAt, merge.tasksSeenAt),
      updatedAt: new Date(),
    })
    .where(eq(users.id, keep.id));

  // Nothing points at it any more (every reference was moved above).
  await tx.delete(users).where(eq(users.id, merge.id));

  // Its primary address signs in as the kept row from now on; its extra
  // emails already moved with the `user_emails.user_id` references above.
  await tx.insert(userEmails).values({ userId: keep.id, email: merge.email, addedById: actorId });

  return { addedEmails: [merge.email, ...theirExtra.map((e) => e.email).sort()], moved, calendar };
}

/** What the confirmation says the merged row owns. */
export interface OwnedSummary {
  leads: number;
  organizations: number;
  tasks: number;
  meetings: number;
  timeline: number;
}

/** Counts of what a person owns, for the merge confirmation (the merge itself moves every reference). */
export async function ownedBy(db: Database | Tx, userId: string): Promise<OwnedSummary> {
  const result = await db.execute<{ leads: number; organizations: number; tasks: number; meetings: number; timeline: number }>(sql`
    select
      (select count(*)::int from leads where assigned_rep_id = ${userId}) as leads,
      (select count(*)::int from organizations where assigned_rep_id = ${userId}) as organizations,
      (select count(*)::int from tasks where owner_id = ${userId}) as tasks,
      (select count(*)::int from meetings where organizer_id = ${userId}) as meetings,
      (select count(*)::int from lead_status_history where changed_by_id = ${userId}) as timeline
  `);
  const row = result.rows[0];
  return {
    leads: Number(row?.leads ?? 0),
    organizations: Number(row?.organizations ?? 0),
    tasks: Number(row?.tasks ?? 0),
    meetings: Number(row?.meetings ?? 0),
    timeline: Number(row?.timeline ?? 0),
  };
}
