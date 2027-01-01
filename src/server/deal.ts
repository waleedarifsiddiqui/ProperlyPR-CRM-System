import { desc, eq, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { statusProbabilities, users } from "@/db/schema";
import {
  describeDealEdit,
  parseDealEdit,
  parseProbabilities,
  resolveProbabilities,
  type DealChanges,
  type ProbabilityCardView,
  type StatusProbabilities,
} from "@/lib/deal";
import type { LeadSummary } from "@/lib/lead-types";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { easternDate } from "@/lib/time";
import { requireAdmin, requireUser } from "./auth";
import { audit, auditDiff } from "./audit";
import { InvalidInputError } from "./errors";
import { displayName } from "./lead-summary";
import { writeLeadChange, type Tx } from "./leads";

/**
 * Deal value, expected close date and probability by status (unit 4.1, done
 * rules `docs/done/reporting.md` 1, 2, 3 and 17). The rules themselves are in
 * src/lib/deal.ts.
 *
 * - `updateLeadDeal`: the record's and the slide-over's Deal block. Goes
 *   through `writeLeadChange` like every other field edit: the lead's row
 *   lock, `canEditLead` (admins; reps on their own and unassigned leads), the
 *   version bump, one `edit` timeline row with the status unchanged, and
 *   `lead.changed` after the commit. It logs no outcome, so the follow-up and
 *   the lead's obligation are untouched (rule 17).
 * - `loadStatusProbabilities`: every status's % (saved rows over the
 *   defaults), read each time a lead is shown, so a status change or a change
 *   on Settings applies at once with no write to any lead.
 * - `getProbabilityCard`, `saveStatusProbabilities`: Settings → "Probability
 *   by status", admins only (`requireAdmin` first, so a rep calling the action
 *   directly is refused).
 */

type Reader = Database | Tx;

/** Every status's %, as a lead is shown: saved rows over the defaults. */
export async function loadStatusProbabilities(reader: Reader): Promise<StatusProbabilities> {
  const rows = await reader.select({ status: statusProbabilities.status, percent: statusProbabilities.percent }).from(statusProbabilities);
  return resolveProbabilities(rows);
}

async function cardView(reader: Reader): Promise<ProbabilityCardView> {
  const percents = await loadStatusProbabilities(reader);
  const [last] = await reader
    .select({ at: statusProbabilities.updatedAt, name: users.name, email: users.email })
    .from(statusProbabilities)
    .leftJoin(users, eq(statusProbabilities.updatedById, users.id))
    .orderBy(desc(statusProbabilities.updatedAt))
    .limit(1);
  return {
    percents,
    lastChange: last ? { at: last.at.toISOString(), byName: last.email ? displayName({ name: last.name, email: last.email }) : null } : null,
  };
}

/** Settings' "Probability by status" card (admins). */
export async function getProbabilityCard(): Promise<ProbabilityCardView> {
  await requireAdmin();
  return cardView(await getDb());
}

/**
 * Saves the %s an admin changed (admins). Each status's row records who
 * changed it and when; the change is also written to the server log.
 * Returns the card as saved and the changes made ("Meeting booked 40% → 50%").
 */
export async function saveStatusProbabilities(input: unknown): Promise<{ view: ProbabilityCardView; changed: string[] }> {
  const user = await requireAdmin();
  const parsed = parseProbabilities(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  const result = await db.transaction(async (tx) => {
    // One admin's save at a time, so the "was" in the log line is what the other one saved.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('properlypr:status-probabilities'))`);
    const before = await loadStatusProbabilities(tx);
    const changed: string[] = [];
    const now = new Date();
    for (const [status, percent] of Object.entries(parsed.percents) as [LeadStatus, number][]) {
      if (before[status] === percent) continue;
      await tx
        .insert(statusProbabilities)
        .values({ status, percent, updatedById: user.id, updatedAt: now })
        .onConflictDoUpdate({ target: statusProbabilities.status, set: { percent, updatedById: user.id, updatedAt: now } });
      changed.push(`${statusLabel(status)} ${before[status]}% → ${percent}%`);
    }
    // Unit 6.3 (done rule platform.md 7): the %s that changed, by status.
    const diff = auditDiff(before as Record<string, unknown>, parsed.percents as Record<string, unknown>);
    if (diff) {
      await audit(tx, {
        actor: user,
        action: "settings.probabilities_changed",
        target: { type: "settings", id: "status_probabilities", label: "Probability by status" },
        ...diff,
        details: { changes: changed },
      });
    }
    return { view: await cardView(tx), changed };
  });
  if (result.changed.length) {
    console.info(`Probability by status changed by ${user.email}: ${result.changed.join(", ")}`);
  }
  return result;
}

/**
 * Sets or clears a lead's deal value and expected close date (the Deal
 * block). Refused with a reason: negative values, values over $100,000,000,
 * close dates more than a year in the past or ten years ahead (src/lib/deal.ts).
 * A save that changes nothing writes nothing.
 */
export async function updateLeadDeal(leadId: string, input: unknown): Promise<{ changed: boolean; lead: LeadSummary }> {
  const user = await requireUser();
  const parsed = parseDealEdit(input, easternDate());
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  let changed = false;
  const result = await writeLeadChange(db, user, leadId, (lead) => {
    const differs: DealChanges = {};
    if ("dealValueCents" in parsed.changes && (parsed.changes.dealValueCents ?? null) !== (lead.dealValueCents ?? null)) {
      differs.dealValueCents = parsed.changes.dealValueCents ?? null;
    }
    if ("expectedCloseDate" in parsed.changes && (parsed.changes.expectedCloseDate ?? null) !== (lead.expectedCloseDate ?? null)) {
      differs.expectedCloseDate = parsed.changes.expectedCloseDate ?? null;
    }
    changed = Object.keys(differs).length > 0;
    if (!changed) return { set: {}, history: null };
    return {
      set: differs,
      history: {
        kind: "edit",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "manual",
        note: describeDealEdit({ dealValueCents: lead.dealValueCents ?? null, expectedCloseDate: lead.expectedCloseDate ?? null }, differs),
      },
    };
  });
  return { changed, lead: result.lead };
}
