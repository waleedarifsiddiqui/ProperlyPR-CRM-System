import { eq, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import {
  contestParticipants,
  googleSheetsConnections,
  inboundCallPicks,
  instantlyCampaignReps,
  leadComments,
  leadRotation,
  receivedEmailReads,
  userEmails,
  users,
  workflowRules,
  type User,
} from "@/db/schema";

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
 * is covered without changing this file (the company meetings calendar's
 * `connected_by_id` included; since unit 3.19a nobody has a calendar of their
 * own). The tables that allow one row per person are settled first, so
 * nothing is duplicated: `instantly_campaign_reps` (one per campaign and
 * person), `received_email_reads` (one per email and person) and the
 * `notifications` overdue digests (one per admin, rep and day) drop the
 * merged row's copy where the kept row already has one; so do unit 3.5's
 * `mention` notifications (one per person and comment) and unit 4.5b's
 * `contest_participants` (one per contest and person), and unit 4.5b's
 * `celebration` notifications (one per person and move; a celebration of the
 * person's own move goes too). Unit 3.3's
 * `lead_rotation` (one row per person) is settled the same way: the kept row
 * keeps its own in/out choice (or its default) and takes the later of the
 * two "last got a lead from the rules" instants; the merged row's
 * `rule_assignments` move with the generic pass below, so the kept row's
 * 30-day count includes them. Unit 3.5's comment mentions (ids in an array
 * and `<@id>` tokens, not foreign keys) are rewritten to the kept row
 * (`moveCommentMentions`) before the generic pass.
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
  // Unit 4.5b: both accounts in one contest stay one participant.
  await tx.execute(sql`
    delete from ${contestParticipants} m
    where m.user_id = ${mergeId}
      and exists (select 1 from ${contestParticipants} k where k.user_id = ${keepId} and k.contest_id = m.contest_id)
  `);
  await tx.execute(sql`
    delete from ${receivedEmailReads} m
    where m.user_id = ${mergeId}
      and exists (select 1 from ${receivedEmailReads} k where k.user_id = ${keepId} and k.received_email_id = m.received_email_id)
  `);
  // Unit 3.3: the lead rotation, keyed by user_id. The kept row's in/out choice stays as it is (no
  // row, or null, is its default by role); its last instant from the rules becomes the later of the
  // two, so the person's place in the round-robin is where their latest lead put them.
  await tx.execute(sql`
    insert into ${leadRotation} (user_id, last_assigned_at)
    select ${keepId}::uuid, m.last_assigned_at from ${leadRotation} m
    where m.user_id = ${mergeId} and m.last_assigned_at is not null
    on conflict (user_id) do update
      set last_assigned_at = greatest(${leadRotation}.last_assigned_at, excluded.last_assigned_at), updated_at = now()
  `);
  await tx.execute(sql`delete from ${leadRotation} where user_id = ${mergeId}`);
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
  // Unit 3.5: one `mention` per person per comment (`notifications_mention_once`). Where both rows were
  // mentioned in the same comment, the merged row's copy goes, so moving `user_id` below can't collide.
  // If that copy was still unread, the kept copy becomes unread too, so the bell doesn't lose it.
  await tx.execute(sql`
    update notifications k set read_at = null, updated_at = now()
    where k.kind = 'mention' and k.user_id = ${keepId} and k.read_at is not null
      and exists (
        select 1 from notifications m
        where m.kind = 'mention' and m.user_id = ${mergeId} and m.comment_id = k.comment_id and m.read_at is null
      )
  `);
  await tx.execute(sql`
    delete from notifications m
    where m.kind = 'mention' and m.user_id = ${mergeId}
      and exists (select 1 from notifications k where k.kind = 'mention' and k.user_id = ${keepId} and k.comment_id = m.comment_id)
  `);
  // Unit 4.5b: a `celebration` goes to every approved user except the rep who made the move, so both accounts
  // got one for the same move (same lead, same rep, same instant). The merged row's copy goes; if it was still
  // unread, the kept copy becomes unread. A celebration of the person's own move (one account told about the
  // other's) goes too, as the rep is never told about their own move.
  await tx.execute(sql`
    update notifications k set read_at = null, updated_at = now()
    where k.kind = 'celebration' and k.user_id = ${keepId} and k.read_at is not null
      and exists (
        select 1 from notifications m
        where m.kind = 'celebration' and m.user_id = ${mergeId} and m.read_at is null
          and m.lead_id is not distinct from k.lead_id and m.actor_id is not distinct from k.actor_id and m.created_at = k.created_at
      )
  `);
  await tx.execute(sql`
    delete from notifications m
    where m.kind = 'celebration' and m.user_id = ${mergeId}
      and exists (
        select 1 from notifications k
        where k.kind = 'celebration' and k.user_id = ${keepId}
          and k.lead_id is not distinct from m.lead_id and k.actor_id is not distinct from m.actor_id and k.created_at = m.created_at
      )
  `);
  await tx.execute(sql`
    delete from notifications
    where kind = 'celebration' and user_id in (${keepId}, ${mergeId}) and actor_id in (${keepId}, ${mergeId})
  `);
  // Unit 3.9: one inbound-call pick per (user_id, phone) (`inbound_call_picks_user_phone_unique`). Where
  // both rows picked a lead for the same number, the older pick goes, so moving `user_id` below can't collide.
  await tx.execute(sql`
    delete from ${inboundCallPicks} d
    using ${inboundCallPicks} o
    where d.user_id in (${keepId}, ${mergeId}) and o.user_id in (${keepId}, ${mergeId})
      and d.user_id <> o.user_id and d.phone = o.phone
      and (d.picked_at, d.id) < (o.picked_at, o.id)
  `);
  // Batch 8 merge (unit 6.5): one Google Sheets connection per person (`google_sheets_connections_user`). Where
  // both accounts connected, the kept account's connection stays and the merged one's row goes (its token is
  // only forgotten, never revoked, as a disconnect does); otherwise the catalog loop moves it to the kept row.
  // The live Sheet's `connected_by_id` has no such rule and moves with the loop.
  await tx.execute(sql`
    delete from ${googleSheetsConnections} m
    where m.user_id = ${mergeId}
      and exists (select 1 from ${googleSheetsConnections} k where k.user_id = ${keepId})
  `);
  // Unit 3.11: `call_script_sheets.user_id` (and `call_scripts.created_by_id` / `updated_by_id`) have no
  // one-per-person rule, so nothing is settled here; the catalog loop in `mergeUserRowsInTx` moves them.
  // Batch 9 merge (unit 4.6): the same for `call_scores.user_id` (one row per call, not per person); the loop
  // moves it, so Sales Analytics' Coaching counts (by the call's agent) follow the calls to the kept account.
}

/**
 * Unit 3.5: a comment's mentions are ids in `lead_comments.mentions` and
 * `<@id>` tokens in its body, not foreign keys, so the catalog loop doesn't
 * see them. The merged id becomes the kept one in both (once each, first
 * place kept), so the kept row keeps the read-only access those mentions give
 * and the comments show the kept person's name. Not an edit: `edited_at`
 * stays. Returns how many comments changed.
 */
async function moveCommentMentions(tx: Tx, keepId: string, mergeId: string): Promise<number> {
  const result = await tx.execute<{ n: number }>(sql`
    with changed as (
      update ${leadComments} c set
        mentions = (
          select array_agg(s.id order by s.first)
          from (
            select case when t.m = ${mergeId}::uuid then ${keepId}::uuid else t.m end as id, min(t.ord) as first
            from unnest(c.mentions) with ordinality as t(m, ord)
            group by 1
          ) s
        ),
        body = regexp_replace(c.body, '<@' || ${mergeId}::text || '>', '<@' || ${keepId}::text || '>', 'gi'),
        updated_at = now()
      where c.mentions @> array[${mergeId}::uuid]
      returning 1
    )
    select count(*)::int as n from changed
  `);
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * Batch 6 merge (unit 6.1 with 3.31, done rule user-emails.md 1: "nothing he
 * owns is lost"): a workflow rule names people by id inside JSON, not by
 * foreign key, so the catalog loop doesn't see them: the "rep assigned to"
 * trigger (`trigger_value` of a `rep_assigned` rule) and the actions'
 * `to` (notify) and `owner` (task). The merged id becomes the kept one in
 * each, in order, so the rule keeps working for the one person. The run log
 * (`workflow_rule_runs.actions_done`) is history and stays as written.
 * Returns how many rules changed.
 */
async function moveWorkflowRulePeople(tx: Tx, keepId: string, mergeId: string): Promise<number> {
  const result = await tx.execute<{ n: number }>(sql`
    with changed as (
      update ${workflowRules} r set
        trigger_value = case when r.trigger_kind = 'rep_assigned' and r.trigger_value = ${mergeId}::text then ${keepId}::text else r.trigger_value end,
        actions = coalesce((
          select jsonb_agg(
            case when e.a ->> 'owner' = ${mergeId}::text
              then jsonb_set(case when e.a ->> 'to' = ${mergeId}::text then jsonb_set(e.a, '{to}', to_jsonb(${keepId}::text)) else e.a end, '{owner}', to_jsonb(${keepId}::text))
              else case when e.a ->> 'to' = ${mergeId}::text then jsonb_set(e.a, '{to}', to_jsonb(${keepId}::text)) else e.a end
            end
            order by e.ord)
          from jsonb_array_elements(r.actions) with ordinality as e(a, ord)
        ), r.actions),
        updated_at = now()
      where (r.trigger_kind = 'rep_assigned' and r.trigger_value = ${mergeId}::text)
        or exists (
          select 1 from jsonb_array_elements(r.actions) as x(a)
          where x.a ->> 'to' = ${mergeId}::text or x.a ->> 'owner' = ${mergeId}::text
        )
      returning 1
    )
    select count(*)::int as n from changed
  `);
  return Number(result.rows[0]?.n ?? 0);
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

  const moved: MergeCounts = {};
  const mentions = await moveCommentMentions(tx, keep.id, merge.id);
  if (mentions > 0) moved["lead_comments.mentions"] = mentions;
  const rulePeople = await moveWorkflowRulePeople(tx, keep.id, merge.id);
  if (rulePeople > 0) moved["workflow_rules.people"] = rulePeople;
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
      // Unit 3.35: a tour either account has seen counts as seen; the kept account's Tours switch stays.
      toursSeen: { ...(merge.toursSeen ?? {}), ...(keep.toursSeen ?? {}) },
      updatedAt: new Date(),
    })
    .where(eq(users.id, keep.id));

  // Nothing points at it any more (every reference was moved above).
  await tx.delete(users).where(eq(users.id, merge.id));

  // Its primary address signs in as the kept row from now on; its extra
  // emails already moved with the `user_emails.user_id` references above.
  await tx.insert(userEmails).values({ userId: keep.id, email: merge.email, addedById: actorId });

  return { addedEmails: [merge.email, ...theirExtra.map((e) => e.email).sort()], moved };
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
