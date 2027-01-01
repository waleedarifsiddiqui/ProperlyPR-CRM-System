import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { contestParticipants, contests, users } from "@/db/schema";
import {
  contestDayText,
  contestMarginText,
  contestOverText,
  contestPhase,
  parseContestInput,
  type ContestResult,
  type ContestSettingsItem,
  type ContestsSettingsView,
  type ContestStanding,
  type ContestTodayView,
  type ScorecardContest,
} from "@/lib/contests";
import { rankBoard, type GoalMetric } from "@/lib/goals";
import { isUuid } from "@/lib/lead-query";
import { addDays, easternDate } from "@/lib/time";
import { requireAdmin, requireUser, type CurrentUser } from "./auth";
import { audit, auditDiff } from "./audit";
import { ConflictError, InvalidInputError, NotFoundError } from "./errors";
import { activeReps, metricCounts } from "./goals";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 4.5b (done rules docs/done/reporting.md 14, 4 and 17): contests.
 *
 * Admins create a contest on Settings → Contests (name, one of the four goal
 * metrics, start and end US Eastern dates, inclusive, at most 92 days, and
 * two or more approved reps), edit it until it starts and cancel it before it
 * ends (kept, marked cancelled). While it runs, Today shows its standings to
 * its participants and to admins (names and numbers: rule 4's exception, the
 * point of a contest); a rep who isn't in it sees nothing of it.
 *
 * Counting: `metricCounts` from src/server/goals.ts, the exact 4.5a
 * definitions (calls made, meetings booked, deals won, revenue), over the
 * contest's dates so far.
 *
 * Closing: no job. The first read after the end date (US Eastern) freezes the
 * final standings in `contests.result` with `ended_at`, once (a conditional
 * update); "Contest over" shows on Today for 7 days after the end date and on
 * the Settings card's history for ever. Cancelling a running contest freezes
 * the standings so far the same way.
 *
 * Rule 17: the only writes are `contests` and `contest_participants` rows.
 */

type Reader = Database | Tx;

const creators = alias(users, "contest_creators");
const cancellers = alias(users, "contest_cancellers");

interface ContestRow {
  id: string;
  name: string;
  metric: GoalMetric;
  startsOn: string;
  endsOn: string;
  cancelledAt: Date | null;
  endedAt: Date | null;
  result: ContestResult | null;
  createdAt: Date;
  createdByName: string | null;
  createdByEmail: string | null;
  cancelledByName: string | null;
  cancelledByEmail: string | null;
}

const contestColumns = {
  id: contests.id,
  name: contests.name,
  metric: contests.metric,
  startsOn: contests.startsOn,
  endsOn: contests.endsOn,
  cancelledAt: contests.cancelledAt,
  endedAt: contests.endedAt,
  result: contests.result,
  createdAt: contests.createdAt,
  createdByName: creators.name,
  createdByEmail: creators.email,
  cancelledByName: cancellers.name,
  cancelledByEmail: cancellers.email,
};

function contestQuery(db: Reader) {
  return db
    .select(contestColumns)
    .from(contests)
    .leftJoin(creators, eq(contests.createdById, creators.id))
    .leftJoin(cancellers, eq(contests.cancelledById, cancellers.id));
}

/** Each contest's participants with their names (as now), by contest. */
async function participantsOf(db: Reader, contestIds: readonly string[]): Promise<Map<string, { id: string; name: string }[]>> {
  const result = new Map<string, { id: string; name: string }[]>();
  if (contestIds.length === 0) return result;
  const rows = await db
    .select({ contestId: contestParticipants.contestId, id: users.id, name: users.name, email: users.email })
    .from(contestParticipants)
    .innerJoin(users, eq(contestParticipants.userId, users.id))
    .where(inArray(contestParticipants.contestId, [...contestIds]))
    .orderBy(asc(users.name), asc(users.email));
  for (const row of rows) {
    const list = result.get(row.contestId) ?? [];
    list.push({ id: row.id, name: displayName(row) ?? row.email });
    result.set(row.contestId, list);
  }
  return result;
}

/** The standings of one contest from its start to `lastDay` (inclusive, US Eastern), ranked (1, 2, 2, 4). */
async function standingsFor(
  db: Reader,
  contest: Pick<ContestRow, "metric" | "startsOn">,
  participants: readonly { id: string; name: string }[],
  lastDay: string,
): Promise<ContestStanding[]> {
  const counts = await metricCounts(
    db,
    contest.metric,
    { from: contest.startsOn, to: addDays(lastDay, 1) },
    participants.map((p) => p.id),
  );
  return rankBoard(participants.map((p) => ({ userId: p.id, name: p.name, count: counts.get(p.id) ?? 0 }))).map((s) => ({
    userId: s.userId,
    name: s.name,
    count: s.count,
    rank: s.rank,
  }));
}

/**
 * Closes every contest whose end date has passed (US Eastern) and isn't
 * closed yet: the final standings over its whole dates go into `result`,
 * once. A second reader at the same moment finds `ended_at` set and writes
 * nothing (the update is conditional).
 */
export async function settleEndedContests(db: Reader, today: string): Promise<void> {
  const due = await db
    .select({ id: contests.id, metric: contests.metric, startsOn: contests.startsOn, endsOn: contests.endsOn })
    .from(contests)
    .where(and(lt(contests.endsOn, today), isNull(contests.endedAt), isNull(contests.cancelledAt)));
  if (due.length === 0) return;
  const people = await participantsOf(
    db,
    due.map((c) => c.id),
  );
  for (const contest of due) {
    const standings = await standingsFor(db, contest, people.get(contest.id) ?? [], contest.endsOn);
    const result: ContestResult = { standings, cancelled: false, closedOn: today };
    // Unit 6.3 (done rule platform.md 7): the close and its audit row in one transaction; only the read that
    // closed it writes the row.
    await db.transaction(async (tx) => {
      const closed = await tx
        .update(contests)
        .set({ result, endedAt: new Date() })
        .where(and(eq(contests.id, contest.id), isNull(contests.endedAt), isNull(contests.cancelledAt)))
        .returning({ id: contests.id, name: contests.name });
      for (const c of closed) {
        await audit(tx, {
          actor: { system: "crm" },
          action: "contest.ended",
          target: { type: "contest", id: c.id, label: c.name },
          after: { endedOn: today },
          details: { standings: standings.length },
        });
      }
    });
  }
}

// --- Today (reporting.md 14: "standings show on Today for participants while it runs") -------

/**
 * Today's contests for the signed-in person. Admins: every running contest
 * and every one that ended in the last 7 days. A rep: only the ones they are
 * in; nothing at all otherwise (no other contest's name or numbers leave the
 * server).
 */
export async function getTodayContests(options: { now?: Date } = {}): Promise<ContestTodayView> {
  const user = await requireUser();
  // Read the clock only after the session (cookies) has made the render dynamic (cacheComponents).
  const now = options.now ?? new Date();
  return loadTodayContests(await getDb(), user, now);
}

export async function loadTodayContests(db: Reader, user: CurrentUser, now: Date): Promise<ContestTodayView> {
  const today = easternDate(now);
  await settleEndedContests(db, today);
  const mine = sql`exists (select 1 from ${contestParticipants} cp where cp.contest_id = ${contests.id} and cp.user_id = ${user.id})`;
  const rows = await contestQuery(db)
    .where(
      and(
        isNull(contests.cancelledAt),
        // Running, or over within the last 7 days.
        lte(contests.startsOn, today),
        gte(contests.endsOn, addDays(today, -7)),
        user.role === "admin" ? undefined : mine,
      ),
    )
    .orderBy(asc(contests.endsOn), asc(contests.name));
  const people = await participantsOf(
    db,
    rows.map((r) => r.id),
  );
  const view: ContestTodayView = { today, viewerId: user.id, running: [], over: [] };
  for (const row of rows) {
    const phase = contestPhase({ ...row, cancelled: false }, today);
    if (phase === "running") {
      const standings = await standingsFor(db, row, people.get(row.id) ?? [], today);
      view.running.push({
        id: row.id,
        name: row.name,
        metric: row.metric,
        startsOn: row.startsOn,
        endsOn: row.endsOn,
        day: contestDayText(row.startsOn, row.endsOn, today),
        standings,
        margin: contestMarginText(row.metric, standings),
      });
    } else if (phase === "over" && row.result) {
      view.over.push({
        id: row.id,
        name: row.name,
        metric: row.metric,
        startsOn: row.startsOn,
        endsOn: row.endsOn,
        text: contestOverText(row.name, row.result),
        standings: row.result.standings,
      });
    }
  }
  view.over.sort((a, b) => b.endsOn.localeCompare(a.endsOn));
  return view;
}

// --- The scorecard: the contests a rep is in (their own place only) --------------------------

/** Upcoming and running contests `userId` is in, with their own rank and count while it runs. */
export async function loadRepContests(db: Reader, userId: string, today: string): Promise<ScorecardContest[]> {
  await settleEndedContests(db, today);
  const rows = await db
    .select({ id: contests.id, name: contests.name, metric: contests.metric, startsOn: contests.startsOn, endsOn: contests.endsOn })
    .from(contests)
    .innerJoin(contestParticipants, and(eq(contestParticipants.contestId, contests.id), eq(contestParticipants.userId, userId)))
    .where(and(isNull(contests.cancelledAt), gte(contests.endsOn, today)))
    .orderBy(asc(contests.startsOn), asc(contests.name));
  const people = await participantsOf(
    db,
    rows.map((r) => r.id),
  );
  const out: ScorecardContest[] = [];
  for (const row of rows) {
    const participants = people.get(row.id) ?? [];
    const running = row.startsOn <= today;
    const mine = running ? (await standingsFor(db, row, participants, today)).find((s) => s.userId === userId) : undefined;
    out.push({
      id: row.id,
      name: row.name,
      metric: row.metric,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      phase: running ? "running" : "upcoming",
      size: participants.length,
      rank: mine?.rank ?? null,
      count: mine?.count ?? null,
    });
  }
  return out;
}

// --- Settings → Contests (admins) ------------------------------------------------------------

async function loadContestsSettings(db: Reader, now: Date): Promise<ContestsSettingsView> {
  const today = easternDate(now);
  await settleEndedContests(db, today);
  const [reps, rows] = await Promise.all([activeReps(db), contestQuery(db).orderBy(desc(contests.startsOn), desc(contests.createdAt))]);
  const people = await participantsOf(
    db,
    rows.map((r) => r.id),
  );
  const current: ContestSettingsItem[] = [];
  const history: ContestSettingsItem[] = [];
  for (const row of rows) {
    const phase = contestPhase({ ...row, cancelled: row.cancelledAt !== null }, today);
    const participants = people.get(row.id) ?? [];
    const item: ContestSettingsItem = {
      id: row.id,
      name: row.name,
      metric: row.metric,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      phase,
      participants,
      createdByName: row.createdByEmail ? displayName({ name: row.createdByName, email: row.createdByEmail }) : null,
      createdAt: row.createdAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelledByName: row.cancelledByEmail ? displayName({ name: row.cancelledByName, email: row.cancelledByEmail }) : null,
      result: row.result,
      standings: phase === "running" ? await standingsFor(db, row, participants, today) : null,
    };
    if (phase === "upcoming" || phase === "running") current.push(item);
    else history.push(item);
  }
  current.sort((a, b) => a.endsOn.localeCompare(b.endsOn) || a.name.localeCompare(b.name));
  history.sort((a, b) => b.endsOn.localeCompare(a.endsOn) || b.createdAt.localeCompare(a.createdAt));
  return { today, reps, current, history };
}

/** Settings → Contests (admins). */
export async function getContestsSettings(options: { now?: Date } = {}): Promise<ContestsSettingsView> {
  await requireAdmin();
  const now = options.now ?? new Date();
  return loadContestsSettings(await getDb(), now);
}

/** Every id must be an approved rep's; otherwise the admin is told to reload. */
async function checkParticipants(db: Reader, ids: readonly string[]): Promise<void> {
  if (ids.some((id) => !isUuid(id))) throw new InvalidInputError("Choose reps from the list.");
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, [...ids]), eq(users.role, "rep"), eq(users.status, "approved")));
  if (rows.length !== ids.length) {
    throw new InvalidInputError("Contests are for approved reps only. Reload the page to see the current team.");
  }
}

/**
 * Creates a contest (admins): see `parseContestInput` for what is checked;
 * every participant must be an approved rep. A contest dated in the past is
 * allowed; it closes on the next read.
 */
export async function createContest(input: unknown, options: { now?: Date } = {}): Promise<ContestsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const parsed = parseContestInput(input, today);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  await checkParticipants(db, parsed.value.participantIds);
  await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(contests)
      .values({
        name: parsed.value.name,
        metric: parsed.value.metric,
        startsOn: parsed.value.startsOn,
        endsOn: parsed.value.endsOn,
        createdById: admin.id,
        updatedById: admin.id,
      })
      .returning({ id: contests.id });
    await tx.insert(contestParticipants).values(parsed.value.participantIds.map((userId) => ({ contestId: row.id, userId })));
    // Unit 6.3 (done rule platform.md 7).
    await audit(tx, {
      actor: admin,
      action: "contest.created",
      target: { type: "contest", id: row.id, label: parsed.value.name },
      after: { ...contestFields(parsed.value) },
    });
  });
  return loadContestsSettings(db, now);
}

/** Unit 6.3: a contest's fields as the audit log keeps them. */
function contestFields(value: { name: string; metric: string; startsOn: string; endsOn: string; participantIds: readonly string[] }) {
  return { name: value.name, metric: value.metric, startsOn: value.startsOn, endsOn: value.endsOn, participantIds: [...value.participantIds].sort() };
}

/** Locks one contest for a change, or `NotFoundError`. */
async function lockContest(tx: Tx, id: unknown) {
  if (typeof id !== "string" || !isUuid(id)) throw new NotFoundError("That contest no longer exists.");
  const [row] = await tx
    .select({ id: contests.id, startsOn: contests.startsOn, endsOn: contests.endsOn, metric: contests.metric, cancelledAt: contests.cancelledAt, endedAt: contests.endedAt })
    .from(contests)
    .where(eq(contests.id, id))
    .for("update")
    .limit(1);
  if (!row) throw new NotFoundError("That contest no longer exists.");
  return row;
}

/**
 * Edits a contest before it starts (admins): name, metric, dates and
 * participants, checked as when creating. Refused once it has started
 * (US Eastern), when it was cancelled, or for an unknown id.
 */
export async function updateContest(input: unknown, options: { now?: Date } = {}): Promise<ContestsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const { id } = (input ?? {}) as Record<string, unknown>;
  const parsed = parseContestInput(input, today);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  await checkParticipants(db, parsed.value.participantIds);
  await db.transaction(async (tx) => {
    const row = await lockContest(tx, id);
    if (row.cancelledAt) throw new ConflictError("This contest was cancelled, so it can't be edited.");
    if (row.startsOn <= today) throw new ConflictError("This contest has started, so it can't be edited any more. Reload the page.");
    const [was] = await tx.select({ name: contests.name }).from(contests).where(eq(contests.id, row.id)).limit(1);
    const wasPeople = (await participantsOf(tx, [row.id])).get(row.id) ?? [];
    await tx
      .update(contests)
      .set({
        name: parsed.value.name,
        metric: parsed.value.metric,
        startsOn: parsed.value.startsOn,
        endsOn: parsed.value.endsOn,
        updatedById: admin.id,
        updatedAt: new Date(),
      })
      .where(eq(contests.id, row.id));
    await tx.delete(contestParticipants).where(eq(contestParticipants.contestId, row.id));
    await tx.insert(contestParticipants).values(parsed.value.participantIds.map((userId) => ({ contestId: row.id, userId })));
    // Unit 6.3: the fields that changed.
    const changes = auditDiff(
      contestFields({ name: was?.name ?? "", metric: row.metric, startsOn: row.startsOn, endsOn: row.endsOn, participantIds: wasPeople.map((p) => p.id) }),
      contestFields(parsed.value),
    );
    if (changes) {
      await audit(tx, { actor: admin, action: "contest.edited", target: { type: "contest", id: row.id, label: parsed.value.name }, ...changes });
    }
  });
  return loadContestsSettings(db, now);
}

/**
 * Cancels a contest that hasn't ended (admins). It is kept, marked cancelled,
 * and leaves Today; a running one keeps its standings so far in `result`
 * (marked cancelled) for the history. Refused when it is already cancelled or
 * over.
 */
export async function cancelContest(input: unknown, options: { now?: Date } = {}): Promise<ContestsSettingsView> {
  const admin = await requireAdmin();
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const { id } = (input ?? {}) as Record<string, unknown>;
  const db = await getDb();
  await db.transaction(async (tx) => {
    const row = await lockContest(tx, id);
    if (row.cancelledAt) throw new ConflictError("This contest is already cancelled.");
    if (row.endedAt || row.endsOn < today) throw new ConflictError("This contest is over, so it can't be cancelled. Reload the page.");
    let result: ContestResult | null = null;
    if (row.startsOn <= today) {
      const people = await participantsOf(tx, [row.id]);
      const standings = await standingsFor(tx, row, people.get(row.id) ?? [], today);
      result = { standings, cancelled: true, closedOn: today };
    }
    await tx
      .update(contests)
      .set({ cancelledAt: new Date(), cancelledById: admin.id, updatedById: admin.id, updatedAt: new Date(), result })
      .where(eq(contests.id, row.id));
    const [named] = await tx.select({ name: contests.name }).from(contests).where(eq(contests.id, row.id)).limit(1);
    await audit(tx, {
      actor: admin,
      action: "contest.cancelled",
      target: { type: "contest", id: row.id, label: named?.name ?? "Contest" },
      before: { cancelledAt: null },
      after: { cancelledAt: new Date() },
      details: { started: row.startsOn <= today },
    });
  });
  return loadContestsSettings(db, now);
}
