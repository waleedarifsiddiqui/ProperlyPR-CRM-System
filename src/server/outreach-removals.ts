import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  instantlyWebhookEvents,
  leadCampaigns,
  leadDialerCampaigns,
  leadEmailMessages,
  leadStatusHistory,
  leads,
  organizations,
  outreachRemovals,
  reviewItems,
  users,
} from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import {
  CRM_ACTOR_LABEL,
  dialerKeptNote,
  dialerRemovedNote,
  instantlyRemovedNote,
  justCallKeptNote,
  justCallRemovedNote,
  removalReasonText,
  sharedWithText,
  type OutreachRemovalRow,
  type RemovalReason,
  type RemovalStatus,
  type RemovalTarget,
} from "@/lib/outreach-removals";
import { requireAdmin } from "@/server/auth";
import { audit, auditDiff } from "./audit";
import { ConflictError, NotFoundError } from "./errors";
import { publishNotificationsChanged } from "./events";
import { deleteAddressFromInstantlyCampaigns } from "./instantly";
import { INSTANTLY_NOT_CONFIGURED_MESSAGE, type InstantlyClient } from "./instantly-api";
import { storeInstantlyThread } from "./instantly-replies";
import { currentInstantlyClient } from "./instantly-settings";
import { justCallClientFromEnv, NOT_CONFIGURED_MESSAGE as JUSTCALL_NOT_CONFIGURED, type JustCallClient } from "./justcall-api";
import { displayName } from "./lead-summary";
import { CRM_ACTOR, publishAppliedChange, type Tx } from "./leads";
import { kickOutreachRemovals, queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { insertReviewItemsInTx, labelActor } from "./notifications";

/**
 * Unit 2.12, "Leaving outreach automatically" (done rule
 * phase2-followups.md 3; docs/architecture.md, "Leaving outreach
 * automatically"). The runner for the removals the lead-changing code queues
 * (src/server/outreach-removal-queue.ts), an admin's Retry, the back-fill
 * for leads blocked before this existed, and what the record, Settings and
 * Review show.
 *
 * - Runs after the response (`after()`); several kicks in one process share
 *   one run. A row is taken with a short lease (`lockedUntil`), so two
 *   servers never work on the same one.
 * - Calls JustCall and Instantly outside any transaction; writes the outcome
 *   in a short one afterwards.
 * - Up to 3 attempts, 2 and then 5 seconds apart; then `failed`, with an
 *   admin-only `removal_failed` Review item. A later success (Retry) resolves it.
 * - Never changes the status, the rep, do not call or do not email. Its
 *   timeline rows are by "CRM (automatic)" (`CRM_ACTOR`).
 * - Before it takes a lead out of a campaign it has replies in, it reads the
 *   conversation from Instantly (unit 2.9), so the replies stay in the CRM.
 */

export const REMOVAL_MAX_ATTEMPTS = 3;
/** The wait before the second and the third attempt. */
export const REMOVAL_BACKOFF_MS = [2_000, 5_000] as const;
/** How long a runner holds a row it took. */
const LEASE_MS = 2 * 60_000;
/** A run waits for a retry due within this long; a later one waits for the next kick. */
const WAIT_LIMIT_MS = 60_000;
/** Rows one run takes before it stops (the next kick goes on). */
const RUN_LIMIT = 200;

export interface RunnerLog {
  warn(message: string, ...rest: unknown[]): void;
  error(message: string, ...rest: unknown[]): void;
}

export interface RunnerDeps {
  db?: Database;
  /** JustCall's client; null when it isn't set up. Default: from the server's environment. */
  justcall?: JustCallClient | null;
  /** Instantly's client; null when it isn't set up. Default: `currentInstantlyClient()`. */
  instantly?: InstantlyClient | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: RunnerLog;
}

export interface RunSummary {
  done: number;
  failed: number;
  retried: number;
  cancelled: number;
}

type Row = typeof outreachRemovals.$inferSelect;

/** Why a removal wasn't made: the error's own words. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";
  return text.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

// --- Running --------------------------------------------------------------------------

const RUN_KEY = Symbol.for("properlypr.outreachRemovalRun");
const runState = globalThis as unknown as { [RUN_KEY]?: { running: Promise<RunSummary> | null; again: boolean } };

/**
 * Runs every removal that is due, then waits for the retries due within a
 * minute and runs those. A call while a run is going on joins it (and the run
 * looks once more before it ends). Never throws.
 */
export function runOutreachRemovals(deps: RunnerDeps = {}): Promise<RunSummary> {
  const state = (runState[RUN_KEY] ??= { running: null, again: false });
  if (state.running) {
    state.again = true;
    return state.running;
  }
  const run = (async () => {
    const total: RunSummary = { done: 0, failed: 0, retried: 0, cancelled: 0 };
    try {
      do {
        state.again = false;
        const part = await drain(deps);
        total.done += part.done;
        total.failed += part.failed;
        total.retried += part.retried;
        total.cancelled += part.cancelled;
      } while (state.again);
    } catch (error) {
      (deps.log ?? console).error("Leaving outreach: a run stopped early.", error);
    } finally {
      state.running = null;
    }
    return total;
  })();
  state.running = run;
  return run;
}

async function drain(deps: RunnerDeps): Promise<RunSummary> {
  const db = deps.db ?? (await getDb());
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const summary: RunSummary = { done: 0, failed: 0, retried: 0, cancelled: 0 };
  for (let taken = 0; taken < RUN_LIMIT; ) {
    const row = await claimNext(db, now());
    if (row) {
      taken++;
      const outcome = await runOne(db, row, deps, now);
      summary[outcome]++;
      continue;
    }
    // Nothing due: wait for a retry due soon, else stop.
    const [next] = await db
      .select({ at: outreachRemovals.nextAttemptAt })
      .from(outreachRemovals)
      .where(eq(outreachRemovals.status, "queued"))
      .orderBy(outreachRemovals.nextAttemptAt)
      .limit(1);
    const wait = next ? next.at.getTime() - now().getTime() : Infinity;
    if (wait > WAIT_LIMIT_MS) break;
    await sleep(Math.max(wait, 50));
  }
  return summary;
}

/** Takes the next due row for this runner (a queued one, or a running one whose runner went away). */
async function claimNext(db: Database, now: Date): Promise<Row | null> {
  const due = sql`((${outreachRemovals.status} = 'queued' and ${outreachRemovals.nextAttemptAt} <= ${now})
    or (${outreachRemovals.status} = 'running' and ${outreachRemovals.lockedUntil} < ${now}))`;
  // Unit 2.16: rows queued together run Sales Dialer and Instantly first and the
  // JustCall contact's deletion last, so the campaign is asked while the contact is surely there.
  const candidates = await db
    .select({ id: outreachRemovals.id })
    .from(outreachRemovals)
    .where(due)
    .orderBy(outreachRemovals.nextAttemptAt, outreachRemovals.createdAt, sql`(${outreachRemovals.target} = 'justcall')`)
    .limit(5);
  for (const { id } of candidates) {
    const [row] = await db
      .update(outreachRemovals)
      .set({
        status: "running",
        attempts: sql`${outreachRemovals.attempts} + 1`,
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        updatedAt: now,
      })
      .where(and(eq(outreachRemovals.id, id), due))
      .returning();
    if (row) return row;
  }
  return null;
}

/** The lead as the runner needs it, Trash included. */
interface LeadState {
  id: string;
  organizationId: string;
  organizationName: string;
  status: typeof leads.$inferSelect.status;
  assignedRepId: string | null;
  justcallContactId: string | null;
  doNotCall: boolean;
  doNotEmail: boolean;
  emailAllowed: string;
  inTrash: boolean;
  paused: boolean;
}

const leadStateColumns = {
  id: leads.id,
  organizationId: leads.organizationId,
  organizationName: organizations.name,
  status: leads.status,
  assignedRepId: leads.assignedRepId,
  justcallContactId: leads.justcallContactId,
  doNotCall: leads.doNotCall,
  doNotEmail: leads.doNotEmail,
  emailAllowed: leads.emailAllowed,
  deletedAt: leads.deletedAt,
  orgDeletedAt: organizations.deletedAt,
  paused: sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id}
    and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`,
};

/**
 * The other leads linked to the same JustCall contact (Trash included). The
 * export reuses a contact JustCall already has for the number, so two leads
 * with one phone share it.
 */
async function leadsSharingContact(reader: Database | Tx, contactId: string, leadId: string): Promise<LeadState[]> {
  const rows = await reader
    .select(leadStateColumns)
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.justcallContactId, contactId), ne(leads.id, leadId)));
  return rows.map(({ deletedAt, orgDeletedAt, ...rest }) => ({ ...rest, inTrash: Boolean(deletedAt || orgDeletedAt), paused: Boolean(rest.paused) }));
}

async function readLead(reader: Database | Tx, leadId: string): Promise<LeadState | null> {
  const [lead] = await reader
    .select(leadStateColumns)
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!lead) return null;
  const { deletedAt, orgDeletedAt, ...rest } = lead;
  return { ...rest, inTrash: Boolean(deletedAt || orgDeletedAt), paused: Boolean(lead.paused) };
}

/** Whether the lead still has to leave this place: the change that queued it may have been undone. */
export function stillBlocked(lead: LeadState, target: RemovalTarget): boolean {
  if (lead.doNotCall || lead.paused || lead.inTrash) return true;
  return target === "instantly" && (lead.doNotEmail || lead.emailAllowed === "no");
}

type Outcome = keyof RunSummary;

/** A lead's timeline row from the runner, to publish after the commit. */
interface Written {
  leadId: string;
  previousAssignedRepId: string | null;
  row: typeof leadStatusHistory.$inferSelect;
  inTrash: boolean;
}

/** Carries what the attempt did; `retry: false` means "fail now, don't try again". */
class AttemptError extends Error {
  constructor(
    message: string,
    readonly retry = true,
  ) {
    super(message);
  }
}

async function runOne(db: Database, row: Row, deps: RunnerDeps, now: () => Date): Promise<Outcome> {
  const log = deps.log ?? console;
  try {
    const lead = await readLead(db, row.leadId);
    if (!lead || !stillBlocked(lead, row.target as RemovalTarget)) {
      await finish(db, row.id, { status: "cancelled", result: { why: lead ? "no longer blocked" : "lead deleted" } }, now());
      // Nothing is left to remove (say an admin's Retry after a restore): its failure item is settled too.
      await resolveReviewItems(db, row);
      return "cancelled";
    }
    const lastAttempt = row.attempts >= REMOVAL_MAX_ATTEMPTS;
    const written =
      row.target === "justcall"
        ? await removeFromJustCall(db, row, lead, deps, now)
        : row.target === "sales_dialer"
          ? await removeFromSalesDialer(db, row, deps, now)
          : await removeFromInstantly(db, row, lead, deps, now, lastAttempt);
    await publishWritten(db, written, log);
    return "done";
  } catch (error) {
    const message = errorText(error);
    const retry = !(error instanceof AttemptError && !error.retry) && row.attempts < REMOVAL_MAX_ATTEMPTS;
    try {
      if (retry) {
        const wait = REMOVAL_BACKOFF_MS[Math.min(row.attempts, REMOVAL_BACKOFF_MS.length) - 1] ?? REMOVAL_BACKOFF_MS[0];
        await db
          .update(outreachRemovals)
          .set({ status: "queued", lastError: message, lockedUntil: null, nextAttemptAt: new Date(now().getTime() + wait), updatedAt: now() })
          .where(eq(outreachRemovals.id, row.id));
        return "retried";
      }
      const { written, notified } = await db.transaction(async (tx) => {
        await tx
          .update(outreachRemovals)
          .set({ status: "failed", lastError: message, lockedUntil: null, finishedAt: now(), updatedAt: now() })
          .where(eq(outreachRemovals.id, row.id));
        const notified = await raiseReviewItem(tx, row, message);
        // On the timeline too, so open screens show the failure at once.
        return { written: await writeRemovalRow(tx, row.leadId, failedNote(row.target as RemovalTarget, message)), notified };
      });
      log.error(`Leaving outreach: couldn't remove lead ${row.leadId} from ${row.target} after ${row.attempts} attempts: ${message}`);
      // Unit 3.2a: the lead's rep, told of the new Review item, counts their bell again.
      publishNotificationsChanged(notified);
      await publishWritten(db, written ? [written] : [], log);
    } catch (writeError) {
      log.error("Leaving outreach: a removal's failure couldn't be recorded.", writeError);
    }
    return "failed";
  }
}

async function finish(
  reader: Database | Tx,
  id: string,
  { status, result }: { status: "done" | "cancelled"; result: Record<string, unknown> },
  at: Date,
): Promise<void> {
  await reader
    .update(outreachRemovals)
    .set({ status, result, lockedUntil: null, finishedAt: at, updatedAt: at })
    .where(eq(outreachRemovals.id, id));
}

/** The timeline row when a removal ran out of attempts. */
function failedNote(target: RemovalTarget, message: string): string {
  if (target === "justcall") return `Removal from JustCall failed (${message}); remove it in JustCall by hand.`;
  if (target === "sales_dialer") {
    return `Removal from the Sales Dialer campaigns failed (${message}); remove it from the campaigns in JustCall's Sales Dialer by hand.`;
  }
  return `Removal from Instantly failed (${message}); remove it in Instantly by hand.`;
}

/**
 * Locks the lead, bumps its version and writes the CRM's timeline row
 * (`outreach_removed`, or since unit 2.16 `dialer_campaign_removed` for a
 * Sales Dialer campaign it left).
 */
async function writeRemovalRow(
  tx: Tx,
  leadId: string,
  note: string,
  set: Partial<typeof leads.$inferInsert> = {},
  kind: "outreach_removed" | "dialer_campaign_removed" = "outreach_removed",
): Promise<Written | null> {
  const [lead] = await tx
    .select({
      status: leads.status,
      version: leads.version,
      assignedRepId: leads.assignedRepId,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      organizationId: leads.organizationId,
      organizationName: organizations.name,
      justcallContactId: leads.justcallContactId,
      justcallExportedAt: leads.justcallExportedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("update", { of: leads })
    .limit(1);
  if (!lead) return null;
  await tx
    .update(leads)
    .set({ ...set, version: lead.version + 1, updatedAt: new Date() })
    .where(eq(leads.id, leadId));
  const [row] = await tx
    .insert(leadStatusHistory)
    .values({
      leadId,
      kind,
      fromStatus: lead.status,
      toStatus: lead.status,
      note,
      source: "crm",
      actorLabel: CRM_ACTOR_LABEL,
      changedById: null,
    })
    .returning();
  // Unit 6.3 (done rule platform.md 7): the CRM's own removal, by `system:crm`.
  const changes = auditDiff(lead as unknown as Record<string, unknown>, set as Record<string, unknown>);
  await audit(tx, {
    actor: { system: "crm" },
    action: kind === "dialer_campaign_removed" ? "lead.removed_from_dialer_campaign" : "lead.removed_from_outreach",
    target: { type: "lead", id: leadId, label: lead.organizationName },
    before: changes?.before ?? null,
    after: changes?.after ?? null,
    details: { organizationId: lead.organizationId, timelineEntryId: row.id, note },
  });
  return { leadId, previousAssignedRepId: lead.assignedRepId, row, inTrash: Boolean(lead.deletedAt || lead.orgDeletedAt) };
}

/** After the commit: `lead.changed` for each lead outside Trash (a trashed one has no open screens). */
async function publishWritten(db: Database, written: Written[], log: RunnerLog): Promise<void> {
  for (const w of written) {
    if (w.inTrash) continue;
    try {
      await publishAppliedChange(db, CRM_ACTOR, w.leadId, { previousAssignedRepId: w.previousAssignedRepId, row: w.row });
    } catch (error) {
      log.error(`Leaving outreach: lead ${w.leadId}'s removal was saved but couldn't be published live.`, error);
    }
  }
}


// --- JustCall --------------------------------------------------------------------------

async function removeFromJustCall(db: Database, row: Row, lead: LeadState, deps: RunnerDeps, now: () => Date): Promise<Written[]> {
  const contactId = lead.justcallContactId;
  if (!contactId) {
    // Not in JustCall (never exported, or removed already).
    await finish(db, row.id, { status: "done", result: { removed: false, contactId: null } }, now());
    await resolveReviewItems(db, row);
    return [];
  }
  const unlink = { justcallContactId: null, justcallExportedAt: null, justcallExportedById: null };
  const sharers = await leadsSharingContact(db, contactId, row.leadId);
  const keptFor = sharers.filter((s) => !stillBlocked(s, "justcall"));
  if (keptFor.length) {
    // Another lead that isn't blocked uses this contact (same number): deleting
    // it would take that lead out of JustCall too. Unlink this lead only.
    const names = [...new Set(keptFor.map((s) => s.organizationName))];
    return db.transaction(async (tx) => {
      const [current] = await tx.select({ contactId: leads.justcallContactId }).from(leads).where(eq(leads.id, row.leadId)).for("update").limit(1);
      const written: Written[] = [];
      if (current && current.contactId === contactId) {
        const w = await writeRemovalRow(tx, row.leadId, justCallKeptNote(row.reason, names), unlink);
        if (w) written.push(w);
      }
      await finish(tx, row.id, { status: "done", result: { removed: true, contactId, kept: true, keptFor: names } }, now());
      await resolveReviewItems(tx, row);
      return written;
    });
  }
  const client = deps.justcall === undefined ? justCallClientFromEnv() : deps.justcall;
  if (!client) throw new AttemptError(JUSTCALL_NOT_CONFIGURED);
  const deleted = await client.deleteContact(contactId);
  let queuedOthers = 0;
  const written = await db.transaction(async (tx) => {
    const [current] = await tx.select({ contactId: leads.justcallContactId }).from(leads).where(eq(leads.id, row.leadId)).for("update").limit(1);
    const out: Written[] = [];
    // Exported again meanwhile (a new contact): that one is the lead's now, and its link stays.
    if (current && current.contactId === contactId) {
      const w = await writeRemovalRow(tx, row.leadId, justCallRemovedNote(row.reason), unlink);
      if (w) out.push(w);
    }
    // The other leads on this contact are all blocked too: each gets its own
    // removal (already queued, usually), which finds the contact gone and unlinks it.
    for (const other of sharers) {
      const reason = reasonFor(other, "justcall");
      if (reason) queuedOthers += await queueOutreachRemovalsInTx(tx, [other.id], reason, { targets: ["justcall"] });
    }
    await finish(tx, row.id, { status: "done", result: { removed: true, contactId, alreadyGone: !deleted } }, now());
    await resolveReviewItems(tx, row);
    return out;
  });
  // This run picks the new rows up; the kick covers a run that stops early.
  if (queuedOthers) kickOutreachRemovals();
  return written;
}

// --- Sales Dialer (unit 2.16) ----------------------------------------------------------

interface OpenDialerRow {
  id: string;
  campaignId: string;
  campaignName: string;
  phone: string;
  dialerContactId: string | null;
}

/**
 * Done rule sales-dialer.md 4: a lead that became do not call, paused or
 * trashed leaves every Sales Dialer campaign the CRM put it in (its open
 * `lead_dialer_campaigns` rows), by `DELETE /v2.1/sales_dialer/campaigns/contact`
 * with the Sales Dialer contact id the add returned, or the number sent then.
 * JustCall keeps one Sales Dialer contact per number: when another lead with
 * the same number, not blocked, is in the same campaign through the CRM, the
 * number is left there (as 2.12 keeps a shared JustCall contact) and only
 * this lead's row is closed. Retries, failure and Review are the runner's.
 * Unit 2.17: also the campaigns in the row's `request` (a blocked lead's
 * number the campaign import found in a campaign the CRM never recorded it
 * in), by the contact id from the campaign's list or the number; they have no
 * row to close, and the timeline row says the same "Removed from Sales Dialer
 * campaign …".
 */
async function removeFromSalesDialer(db: Database, row: Row, deps: RunnerDeps, now: () => Date): Promise<Written[]> {
  const open: OpenDialerRow[] = await db
    .select({
      id: leadDialerCampaigns.id,
      campaignId: leadDialerCampaigns.campaignId,
      campaignName: leadDialerCampaigns.campaignName,
      phone: leadDialerCampaigns.phone,
      dialerContactId: leadDialerCampaigns.dialerContactId,
    })
    .from(leadDialerCampaigns)
    .where(and(eq(leadDialerCampaigns.leadId, row.leadId), isNull(leadDialerCampaigns.removedAt)));
  // Unit 2.17: campaigns the CRM never recorded the lead in (the campaign import found a blocked
  // lead's number there), carried on the row itself. They have no row to close.
  const requested: OpenDialerRow[] = (row.request?.campaigns ?? [])
    .filter((c) => typeof c?.campaignId === "string" && /^\d{1,15}$/.test(c.campaignId) && /^\+1\d{10}$/.test(c.phone ?? ""))
    .filter((c) => !open.some((o) => o.campaignId === c.campaignId && o.phone === c.phone))
    .map((c, i) => ({
      id: `request:${i}`,
      campaignId: c.campaignId,
      campaignName: typeof c.campaignName === "string" && c.campaignName ? c.campaignName : `Campaign ${c.campaignId}`,
      phone: c.phone,
      dialerContactId: typeof c.dialerContactId === "string" && /^\d+$/.test(c.dialerContactId) ? c.dialerContactId : null,
    }));
  const all = [...open, ...requested];
  if (!all.length) {
    await finish(db, row.id, { status: "done", result: { removed: false, campaigns: [] } }, now());
    await resolveReviewItems(db, row);
    return [];
  }

  const keptFor = new Map<string, string[]>();
  for (const r of all) {
    const others = await db
      .select(leadStateColumns)
      .from(leadDialerCampaigns)
      .innerJoin(leads, eq(leadDialerCampaigns.leadId, leads.id))
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(
        and(
          eq(leadDialerCampaigns.campaignId, r.campaignId),
          eq(leadDialerCampaigns.phone, r.phone),
          isNull(leadDialerCampaigns.removedAt),
          ne(leadDialerCampaigns.leadId, row.leadId),
        ),
      );
    const stillCalled = others
      .map(({ deletedAt, orgDeletedAt, ...rest }) => ({ ...rest, inTrash: Boolean(deletedAt || orgDeletedAt), paused: Boolean(rest.paused) }))
      .filter((o) => !stillBlocked(o, "sales_dialer"));
    if (stillCalled.length) keptFor.set(r.id, [...new Set(stillCalled.map((o) => o.organizationName))]);
  }

  const toRemove = all.filter((r) => !keptFor.has(r.id));
  const alreadyGone: string[] = [];
  if (toRemove.length) {
    const client = deps.justcall === undefined ? justCallClientFromEnv() : deps.justcall;
    if (!client) throw new AttemptError(JUSTCALL_NOT_CONFIGURED);
    for (const r of toRemove) {
      let removed = await client.removeFromDialerCampaign({ campaignId: r.campaignId, contactId: r.dialerContactId, phone: r.phone });
      // The contact id JustCall gave may be gone while the number is still there (a contact made again).
      if (!removed && r.dialerContactId) {
        removed = await client.removeFromDialerCampaign({ campaignId: r.campaignId, contactId: null, phone: r.phone });
      }
      if (!removed) alreadyGone.push(r.campaignName);
    }
  }

  return db.transaction(async (tx) => {
    const at = now();
    if (open.length) {
      await tx
        .update(leadDialerCampaigns)
        .set({ removedAt: at, removedReason: row.reason, updatedAt: at })
        .where(
          and(
            inArray(
              leadDialerCampaigns.id,
              open.map((r) => r.id),
            ),
            isNull(leadDialerCampaigns.removedAt),
          ),
        );
    }
    // One line per campaign and outcome (a lead added again after a phone edit has two rows in one campaign).
    const lines = new Set(
      all.map((r) => {
        const kept = keptFor.get(r.id);
        return kept ? dialerKeptNote(r.campaignName, row.reason, kept) : dialerRemovedNote(r.campaignName, row.reason);
      }),
    );
    const w = await writeRemovalRow(tx, row.leadId, [...lines].join("\n"), {}, "dialer_campaign_removed");
    const kept = [...new Set([...keptFor.values()].flat())];
    await finish(
      tx,
      row.id,
      {
        status: "done",
        result: {
          removed: true,
          campaigns: [...new Set(all.map((r) => r.campaignName))],
          ...(alreadyGone.length ? { alreadyGone } : {}),
          ...(kept.length ? { kept: true, keptFor: kept } : {}),
        },
      },
      at,
    );
    await resolveReviewItems(tx, row);
    return w ? [w] : [];
  });
}

// --- Instantly -------------------------------------------------------------------------

interface OpenCampaignRow {
  id: string;
  campaignId: string;
  campaignName: string;
  email: string;
}

const addressOf = (email: string) => email.trim().toLowerCase();

/** Whether the lead has replied in this campaign (a stored inbound email, or a reply event for the address). */
async function hasReplies(db: Database, leadId: string, address: string, campaignId: string): Promise<boolean> {
  const [stored] = await db
    .select({ id: leadEmailMessages.id })
    .from(leadEmailMessages)
    .where(and(eq(leadEmailMessages.leadId, leadId), eq(leadEmailMessages.campaignId, campaignId), eq(leadEmailMessages.direction, "in")))
    .limit(1);
  if (stored) return true;
  const [event] = await db
    .select({ id: instantlyWebhookEvents.id })
    .from(instantlyWebhookEvents)
    .where(
      and(
        inArray(instantlyWebhookEvents.eventType, ["reply_received", "auto_reply_received"]),
        sql`lower(btrim(${instantlyWebhookEvents.leadEmail})) = ${address}`,
        eq(instantlyWebhookEvents.campaignId, campaignId),
      ),
    )
    .limit(1);
  return Boolean(event);
}

async function removeFromInstantly(
  db: Database,
  row: Row,
  lead: LeadState,
  deps: RunnerDeps,
  now: () => Date,
  lastAttempt: boolean,
): Promise<Written[]> {
  const open: OpenCampaignRow[] = await db
    .select({ id: leadCampaigns.id, campaignId: leadCampaigns.campaignId, campaignName: leadCampaigns.campaignName, email: leadCampaigns.email })
    .from(leadCampaigns)
    .where(and(eq(leadCampaigns.leadId, row.leadId), isNull(leadCampaigns.removedAt)));
  if (!open.length) {
    await finish(db, row.id, { status: "done", result: { removed: false, campaigns: [] } }, now());
    await resolveReviewItems(db, row);
    return [];
  }
  const client = deps.instantly === undefined ? currentInstantlyClient() : deps.instantly;
  if (!client) throw new AttemptError(INSTANTLY_NOT_CONFIGURED_MESSAGE);

  const byAddress = new Map<string, OpenCampaignRow[]>();
  for (const r of open) byAddress.set(addressOf(r.email), [...(byAddress.get(addressOf(r.email)) ?? []), r]);

  // Unit 2.9 first: the conversation, while Instantly still has the lead.
  const repliesRead: string[] = [];
  const repliesNotRead: string[] = [];
  for (const [address, rows] of byAddress) {
    for (const r of rows) {
      if (!(await hasReplies(db, row.leadId, address, r.campaignId))) continue;
      const read = await storeInstantlyThread(
        db,
        client,
        {
          leadIds: [row.leadId],
          address,
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          webhookEventId: null,
          fallback: null,
          includeTrash: true,
        },
        { log: deps.log ?? console },
      );
      if (read.status === "failed") {
        // Better to stop the emails than to keep the replies: on the last attempt it goes ahead.
        if (!lastAttempt) throw new AttemptError(`Couldn't read the replies in “${r.campaignName}” first (${read.error ?? "unknown error"})`);
        repliesNotRead.push(r.campaignName);
      } else {
        repliesRead.push(r.campaignName);
      }
    }
  }

  let deleted = 0;
  for (const [address, rows] of byAddress) {
    const result = await deleteAddressFromInstantlyCampaigns(client, address, { campaignIds: [...new Set(rows.map((r) => r.campaignId))] });
    deleted += result.deleted;
  }

  return db.transaction(async (tx) => {
    const at = now();
    const written: Written[] = [];
    // The lead's own rows, then any other lead's open row for the same address and campaign: Instantly
    // keeps one lead per address in a campaign, so it is out of the campaign too.
    const closed = await tx
      .update(leadCampaigns)
      .set({ removedAt: at, removedReason: row.reason, updatedAt: at })
      .where(
        and(
          isNull(leadCampaigns.removedAt),
          or(
            inArray(
              leadCampaigns.id,
              open.map((r) => r.id),
            ),
            ...open.map(
              (r) => sql`(lower(btrim(${leadCampaigns.email})) = ${addressOf(r.email)} and ${leadCampaigns.campaignId} = ${r.campaignId})`,
            ),
          ),
        ),
      )
      .returning({ leadId: leadCampaigns.leadId, campaignName: leadCampaigns.campaignName });
    const notes = new Map<string, string[]>();
    for (const c of closed) {
      const note =
        c.leadId === row.leadId
          ? instantlyRemovedNote(c.campaignName, row.reason)
          : `Removed from Instantly campaign “${c.campaignName}”: the same address was taken out for another lead (${removalReasonText(row.reason)}).`;
      notes.set(c.leadId, [...(notes.get(c.leadId) ?? []), note]);
    }
    for (const [leadId, lines] of notes) {
      const w = await writeRemovalRow(tx, leadId, lines.join("\n"));
      if (w) written.push(w);
    }
    const campaigns = [...new Set(open.map((r) => r.campaignName))];
    await finish(
      tx,
      row.id,
      {
        status: "done",
        result: {
          removed: true,
          campaigns,
          deleted,
          ...(repliesRead.length ? { repliesRead } : {}),
          ...(repliesNotRead.length ? { repliesNotRead } : {}),
        },
      },
      at,
    );
    await resolveReviewItems(tx, row);
    return written;
  });
}

// --- Unit 2.7's unsubscribe follow-up ----------------------------------------------------

/**
 * After unit 2.7's follow-up took an unsubscribed address out of Instantly's
 * campaigns and closed the CRM's rows for it: a timeline row on each lead
 * ("Removed from Instantly campaign “X”: marked do not email.") and a done
 * removal, as the runner records its own. Never throws.
 */
export async function recordCampaignsLeft(
  db: Database,
  closed: { leadId: string; campaignName: string }[],
  reason: RemovalReason,
  { log = console }: { log?: RunnerLog } = {},
): Promise<void> {
  if (!closed.length) return;
  try {
    const byLead = new Map<string, string[]>();
    for (const c of closed) byLead.set(c.leadId, [...(byLead.get(c.leadId) ?? []), c.campaignName]);
    const written = await db.transaction(async (tx) => {
      const out: Written[] = [];
      const at = new Date();
      for (const [leadId, names] of byLead) {
        const w = await writeRemovalRow(tx, leadId, names.map((n) => instantlyRemovedNote(n, reason)).join("\n"));
        if (w) out.push(w);
        await tx.insert(outreachRemovals).values({
          leadId,
          target: "instantly",
          reason,
          status: "done",
          attempts: 1,
          finishedAt: at,
          result: { removed: true, campaigns: [...new Set(names)], via: "unsubscribe" },
        });
        await resolveReviewItems(tx, { leadId, target: "instantly" });
      }
      return out;
    });
    await publishWritten(db, written, log);
  } catch (error) {
    log.error("Leaving outreach: an unsubscribe's campaign removal couldn't be recorded on the leads.", error);
  }
}

/**
 * After unit 2.7's follow-up: the leads still in a campaign the CRM put them
 * in with this address (its removal failed) and the leads the event marked
 * do not email that are still in a campaign with another address get a
 * removal of their own (retried, shown on the record, failed → Review).
 * Never throws.
 */
export async function queueRemovalsForAddress(
  db: Database,
  email: string,
  reason: RemovalReason,
  { log = console, leadIds = [] }: { log?: RunnerLog; leadIds?: string[] } = {},
): Promise<number> {
  try {
    const rows = await db
      .selectDistinct({ leadId: leadCampaigns.leadId })
      .from(leadCampaigns)
      .where(and(isNull(leadCampaigns.removedAt), sql`lower(btrim(${leadCampaigns.email})) = ${addressOf(email)}`));
    const queued = await queueOutreachRemovalsInTx(
      db,
      [...rows.map((r) => r.leadId), ...leadIds],
      reason,
      { targets: ["instantly"] },
    );
    if (queued) kickOutreachRemovals();
    return queued;
  } catch (error) {
    log.error("Leaving outreach: the removals for an unsubscribed address couldn't be queued.", error);
    return 0;
  }
}

/**
 * Unit 2.7's follow-up, before it takes an unsubscribed address out of
 * Instantly's campaigns: the conversation of each lead that replied in one
 * of the CRM's open campaign rows with that address is read first (unit 2.9).
 * Best effort; never throws.
 */
export async function readRepliesBeforeLeaving(
  db: Database,
  client: InstantlyClient,
  email: string,
  { log = console }: { log?: RunnerLog } = {},
): Promise<void> {
  try {
    const address = addressOf(email);
    const rows = await db
      .select({ leadId: leadCampaigns.leadId, campaignId: leadCampaigns.campaignId, campaignName: leadCampaigns.campaignName })
      .from(leadCampaigns)
      .where(and(isNull(leadCampaigns.removedAt), sql`lower(btrim(${leadCampaigns.email})) = ${address}`));
    for (const r of rows) {
      if (!(await hasReplies(db, r.leadId, address, r.campaignId))) continue;
      await storeInstantlyThread(
        db,
        client,
        { leadIds: [r.leadId], address, campaignId: r.campaignId, campaignName: r.campaignName, webhookEventId: null, fallback: null, includeTrash: true },
        { log },
      );
    }
  } catch (error) {
    log.error("Leaving outreach: the replies couldn't be read before an unsubscribed address left its campaigns.", error);
  }
}

// --- Review ---------------------------------------------------------------------------

/**
 * One open `removal_failed` item per lead and place; admins only (src/server/review.ts).
 * Unit 3.2a: a new item tells the lead's rep (done rule notifications.md 1(b));
 * returns who was told.
 */
async function raiseReviewItem(tx: Tx, row: Row, message: string): Promise<string[]> {
  const [open] = await tx
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.leadId, row.leadId),
        eq(reviewItems.reason, "removal_failed"),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details}->>'target' = ${row.target}`,
      ),
    )
    .limit(1);
  const [lead] = await tx.select({ organizationId: leads.organizationId }).from(leads).where(eq(leads.id, row.leadId)).limit(1);
  if (!lead) return [];
  const where = row.target === "justcall" ? "JustCall" : row.target === "sales_dialer" ? "its Sales Dialer campaigns" : "its Instantly campaigns";
  const by = row.target === "justcall" ? "in JustCall" : row.target === "sales_dialer" ? "in JustCall's Sales Dialer" : "in Instantly";
  const note = `The CRM couldn't remove this lead from ${where} (${removalReasonText(row.reason)}): ${message}. Remove it ${by} by hand, or retry from the record or Settings → Leaving outreach.`;
  const details = { note, target: row.target, removalId: row.id, reason: row.reason, error: message };
  if (open) {
    await tx.update(reviewItems).set({ details, updatedAt: new Date() }).where(eq(reviewItems.id, open.id));
    return [];
  }
  const { notified } = await insertReviewItemsInTx(
    tx,
    [{ organizationId: lead.organizationId, leadId: row.leadId, reason: "removal_failed", details }],
    labelActor(CRM_ACTOR_LABEL),
  );
  return notified;
}

/** The removal went through: its open `removal_failed` item is settled (by the CRM, no person). */
async function resolveReviewItems(reader: Database | Tx, row: { leadId: string; target: string }): Promise<void> {
  const now = new Date();
  await reader
    .update(reviewItems)
    .set({ resolvedAt: now, resolvedById: null, updatedAt: now })
    .where(
      and(
        eq(reviewItems.leadId, row.leadId),
        eq(reviewItems.reason, "removal_failed"),
        isNull(reviewItems.resolvedAt),
        sql`${reviewItems.details}->>'target' = ${row.target}`,
      ),
    );
}

// --- Admins: Retry and the back-fill ----------------------------------------------------------

/**
 * An admin's Retry on a failed removal: queued again with fresh attempts,
 * run after the response. Its Review item stays open until it succeeds.
 */
export async function retryOutreachRemoval(removalId: string): Promise<void> {
  const admin = await requireAdmin();
  if (typeof removalId !== "string" || !isUuid(removalId)) throw new NotFoundError();
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(outreachRemovals).where(eq(outreachRemovals.id, removalId)).for("update").limit(1);
    if (!row) throw new NotFoundError("That removal isn't there any more. Reload the page.");
    if (row.status !== "failed") throw new ConflictError("That removal isn't failed any more. Reload the page.");
    const [active] = await tx
      .select({ id: outreachRemovals.id })
      .from(outreachRemovals)
      .where(
        and(
          eq(outreachRemovals.leadId, row.leadId),
          eq(outreachRemovals.target, row.target),
          inArray(outreachRemovals.status, ["queued", "running"]),
        ),
      )
      .limit(1);
    // Another removal for the same place is on its way already; it does the work.
    if (active) return;
    await tx
      .update(outreachRemovals)
      .set({
        status: "queued",
        attempts: 0,
        nextAttemptAt: new Date(),
        lockedUntil: null,
        lastError: null,
        finishedAt: null,
        requestedById: admin.id,
        updatedAt: new Date(),
      })
      .where(eq(outreachRemovals.id, removalId));
    // Unit 6.3: an admin's Retry.
    const [lead] = await tx
      .select({ name: organizations.name, organizationId: organizations.id })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, row.leadId))
      .limit(1);
    await audit(tx, {
      actor: admin,
      action: "settings.removal_retried",
      target: { type: "lead", id: row.leadId, label: lead?.name ?? "" },
      before: { status: "failed", lastError: row.lastError },
      after: { status: "queued" },
      details: { removalId, target: row.target, organizationId: lead?.organizationId ?? null },
    });
  });
  kickOutreachRemovals();
}

/** The place's reason for a blocked lead, most serious first. */
function reasonFor(lead: { doNotCall: boolean; inTrash: boolean; paused: boolean; doNotEmail: boolean; emailAllowed: string }, target: RemovalTarget): RemovalReason | null {
  if (lead.doNotCall) return "do_not_call";
  if (lead.inTrash) return "trashed";
  if (lead.paused) return "paused";
  if (target !== "instantly") return null;
  if (lead.doNotEmail) return "do_not_email";
  if (lead.emailAllowed === "no") return "email_not_allowed";
  return null;
}

/**
 * "Queue removals for existing blocked leads" (admins, Settings → Leaving
 * outreach): for leads blocked before unit 2.12 was deployed, which nothing
 * has queued. Queues each blocked lead (Trash included) that is still in
 * JustCall or an Instantly campaign, once: a lead with a removal queued
 * already keeps it, and a lead the CRM took out has nothing left to remove.
 * Returns how many removals it queued.
 */
export async function queueRemovalsForBlockedLeads(): Promise<BackfillCounts> {
  const admin = await requireAdmin();
  const db = await getDb();
  return queueBlockedLeads(db, admin.id);
}

/**
 * What the back-fill did: removals it queued, and `waiting`, the ones that
 * were queued or running already (for example left "Being removed…" by a
 * server restart). It starts the runner either way, so those run again.
 */
export interface BackfillCounts {
  queued: number;
  justcall: number;
  instantly: number;
  /** Unit 2.16: Sales Dialer campaign removals queued. */
  sales_dialer: number;
  waiting: number;
}

/** The back-fill's work (`queueRemovalsForBlockedLeads`), for tests and scripts. */
export async function queueBlockedLeads(db: Database, requestedById: string | null): Promise<BackfillCounts> {
  const paused = sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id}
    and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`;
  const inCampaign = sql<boolean>`exists (select 1 from ${leadCampaigns} where ${leadCampaigns.leadId} = ${leads.id}
    and ${leadCampaigns.removedAt} is null)`;
  const inDialer = sql<boolean>`exists (select 1 from ${leadDialerCampaigns} where ${leadDialerCampaigns.leadId} = ${leads.id}
    and ${leadDialerCampaigns.removedAt} is null)`;
  const candidates = await db
    .select({
      id: leads.id,
      justcallContactId: leads.justcallContactId,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      paused,
      inCampaign,
      inDialer,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(or(isNotNull(leads.justcallContactId), inCampaign, inDialer), or(eq(leads.doNotCall, true), isNotNull(leads.deletedAt), isNotNull(organizations.deletedAt), paused, eq(leads.doNotEmail, true), eq(leads.emailAllowed, "no"))));
  const counts: BackfillCounts = { queued: 0, justcall: 0, instantly: 0, sales_dialer: 0, waiting: 0 };
  const [{ active }] = await db
    .select({ active: sql<number>`count(*)::int` })
    .from(outreachRemovals)
    .where(inArray(outreachRemovals.status, ["queued", "running"]));
  counts.waiting = Number(active);
  await db.transaction(async (tx) => {
    for (const c of candidates) {
      const lead = { ...c, inTrash: Boolean(c.deletedAt || c.orgDeletedAt), paused: Boolean(c.paused) };
      for (const target of ["justcall", "instantly", "sales_dialer"] as const) {
        const inPlace = target === "justcall" ? Boolean(c.justcallContactId) : target === "instantly" ? Boolean(c.inCampaign) : Boolean(c.inDialer);
        if (!inPlace) continue;
        const reason = reasonFor(lead, target);
        if (!reason) continue;
        const added = await queueOutreachRemovalsInTx(tx, [c.id], reason, { targets: [target], requestedById });
        counts[target] += added;
        counts.queued += added;
      }
    }
  });
  // Always: removals left queued or running (a restart mid-run) start again too;
  // the runner takes a running one back once its lease has run out.
  kickOutreachRemovals();
  return counts;
}

// --- Settings --------------------------------------------------------------------------

function summaryOf(row: Row): string | null {
  const result = (row.result ?? {}) as Record<string, unknown>;
  if (row.status === "cancelled") return "Not needed: the lead isn't blocked any more.";
  if (row.status !== "done") return null;
  if (!result.removed) {
    if (row.target === "justcall") return "It wasn't in JustCall.";
    return row.target === "sales_dialer" ? "It was in no Sales Dialer campaign." : "It was in no Instantly campaign.";
  }
  if (row.target === "sales_dialer") {
    const left = Array.isArray(result.campaigns) ? (result.campaigns as string[]) : [];
    const names = Array.isArray(result.keptFor) ? (result.keptFor as string[]) : [];
    const kept = names.length ? ` The number was left where ${sharedWithText(names)} has it too.` : "";
    return `${left.length ? `Left Sales Dialer campaign ${left.map((c) => `“${c}”`).join(", ")}.` : "Left its Sales Dialer campaigns."}${kept}`;
  }
  if (row.target === "justcall") {
    if (result.kept) {
      const names = Array.isArray(result.keptFor) ? (result.keptFor as string[]) : [];
      return `Unlinked; the JustCall contact was kept because ${names.length ? sharedWithText(names) : "another organization"} uses it too.`;
    }
    return result.alreadyGone ? "JustCall had no such contact any more; the link was cleared." : "Contact deleted from JustCall.";
  }
  const campaigns = Array.isArray(result.campaigns) ? (result.campaigns as string[]) : [];
  const via = result.via === "unsubscribe" ? " (with the unsubscribe)" : "";
  return campaigns.length ? `Left ${campaigns.map((c) => `“${c}”`).join(", ")}${via}.` : `Left its campaigns${via}.`;
}

/** Settings → Leaving outreach: the latest 50 removals (admins only). */
export async function listOutreachRemovals(): Promise<OutreachRemovalRow[]> {
  await requireAdmin();
  const db = await getDb();
  const rows = await db
    .select({
      removal: outreachRemovals,
      organizationId: organizations.id,
      organizationName: organizations.name,
      leadDeletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      requestedByName: users.name,
      requestedByEmail: users.email,
    })
    .from(outreachRemovals)
    .innerJoin(leads, eq(outreachRemovals.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(users, eq(outreachRemovals.requestedById, users.id))
    .orderBy(desc(outreachRemovals.createdAt), desc(outreachRemovals.id))
    .limit(50);
  return rows.map((r) => ({
    id: r.removal.id,
    leadId: r.removal.leadId,
    organizationId: r.organizationId,
    organizationName: r.organizationName,
    inTrash: Boolean(r.leadDeletedAt || r.orgDeletedAt),
    target: r.removal.target as RemovalTarget,
    reason: r.removal.reason as RemovalReason,
    status: r.removal.status as RemovalStatus,
    attempts: r.removal.attempts,
    lastError: r.removal.lastError,
    summary: summaryOf(r.removal),
    requestedByName: r.requestedByEmail ? displayName({ name: r.requestedByName, email: r.requestedByEmail }) : null,
    createdAt: r.removal.createdAt.toISOString(),
    finishedAt: r.removal.finishedAt?.toISOString() ?? null,
  }));
}
