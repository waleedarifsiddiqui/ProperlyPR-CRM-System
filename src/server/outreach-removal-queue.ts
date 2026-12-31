import { and, desc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { after } from "next/server";
import type { Database } from "@/db/client";
import { leadCampaigns, leadDialerCampaigns, leads, outreachRemovals, type DialerRemovalRequest } from "@/db/schema";
import type { OutreachRemovals, OutreachRemovalView, RemovalReason, RemovalTarget } from "@/lib/outreach-removals";
import type { Tx } from "./leads";

/**
 * Unit 2.12, the queue half of "Leaving outreach automatically" (the runner
 * is src/server/outreach-removals.ts). Kept apart from the runner so the
 * modules that change leads (leads.ts, outreach.ts, organizations.ts,
 * imports.ts) can queue removals inside their own transactions without
 * importing the JustCall and Instantly clients.
 *
 * The change that makes a lead do not call, paused or trashed (and, for
 * Instantly, do not email or Email allowed = No) calls
 * `queueOutreachRemovalsInTx` in the same transaction: a row per place the
 * lead is in (a JustCall contact id; an open `lead_campaigns` row), none for
 * a lead in neither. After the commit, `kickOutreachRemovals()` asks for the
 * runner to run after the response (`after()`); nothing here calls JustCall
 * or Instantly.
 */

type Reader = Database | Tx;

/**
 * Queues removals for these leads, in the caller's transaction: JustCall for
 * each lead with a JustCall contact, Instantly for each lead with an open
 * `lead_campaigns` row, and (unit 2.16) Sales Dialer for each lead with an
 * open `lead_dialer_campaigns` row (`targets` limits which). A lead that
 * already has a queued or running removal for that place keeps it (one at a
 * time). Returns how many rows it added.
 *
 * Every change that makes a lead do not call, paused or trashed calls this
 * with the default targets, so the Sales Dialer removal is queued in the same
 * transaction as the JustCall contact's deletion (done rule sales-dialer.md 4);
 * do not email and Email allowed No name `instantly` only, so they never
 * take a lead out of the Sales Dialer.
 */
export async function queueOutreachRemovalsInTx(
  tx: Reader,
  leadIds: string[],
  reason: RemovalReason,
  {
    targets = ["justcall", "instantly", "sales_dialer"],
    requestedById = null,
  }: { targets?: RemovalTarget[]; requestedById?: string | null } = {},
): Promise<number> {
  const ids = [...new Set(leadIds)];
  if (!ids.length || !targets.length) return 0;
  const rows: (typeof outreachRemovals.$inferInsert)[] = [];
  if (targets.includes("justcall")) {
    const exported = await tx
      .select({ id: leads.id })
      .from(leads)
      .where(and(inArray(leads.id, ids), isNotNull(leads.justcallContactId)));
    for (const lead of exported) rows.push({ leadId: lead.id, target: "justcall", reason, requestedById });
  }
  if (targets.includes("instantly")) {
    const campaigned = await tx
      .selectDistinct({ id: leadCampaigns.leadId })
      .from(leadCampaigns)
      .where(and(inArray(leadCampaigns.leadId, ids), isNull(leadCampaigns.removedAt)));
    for (const lead of campaigned) rows.push({ leadId: lead.id, target: "instantly", reason, requestedById });
  }
  if (targets.includes("sales_dialer")) {
    const dialled = await tx
      .selectDistinct({ id: leadDialerCampaigns.leadId })
      .from(leadDialerCampaigns)
      .where(and(inArray(leadDialerCampaigns.leadId, ids), isNull(leadDialerCampaigns.removedAt)));
    for (const lead of dialled) rows.push({ leadId: lead.id, target: "sales_dialer", reason, requestedById });
  }
  if (!rows.length) return 0;
  const added = await tx.insert(outreachRemovals).values(rows).onConflictDoNothing().returning({ id: outreachRemovals.id });
  return added.length;
}

/** Whether two requests name the same campaign and number. */
const sameRequest = (a: DialerRemovalRequest, b: DialerRemovalRequest) => a.campaignId === b.campaignId && a.phone === b.phone;

/**
 * Unit 2.17 (done rule campaign-import.md 4): asks the runner to take a
 * blocked lead's number out of a Sales Dialer campaign the CRM never recorded
 * it in (the campaign import found a do-not-call or paused lead's number in a
 * campaign loaded in JustCall directly). A `sales_dialer` row carrying the
 * campaign in `request`, in the caller's transaction; the lead gets no
 * `lead_dialer_campaigns` row. If the lead already has a queued Sales Dialer
 * removal, the campaign is added to its request; if one is running right
 * now, nothing is queued (`"running"`: the next import asks again, since the
 * number is still in the campaign). Kick the runner after the commit.
 */
export async function queueDialerRemovalRequestInTx(
  tx: Reader,
  leadId: string,
  reason: RemovalReason,
  campaign: DialerRemovalRequest,
  requestedById: string | null,
): Promise<"queued" | "merged" | "running"> {
  const [active] = await tx
    .select({ id: outreachRemovals.id, status: outreachRemovals.status, request: outreachRemovals.request })
    .from(outreachRemovals)
    .where(
      and(
        eq(outreachRemovals.leadId, leadId),
        eq(outreachRemovals.target, "sales_dialer"),
        inArray(outreachRemovals.status, ["queued", "running"]),
      ),
    )
    .for("update")
    .limit(1);
  if (active?.status === "running") return "running";
  if (active) {
    const campaigns = active.request?.campaigns ?? [];
    if (!campaigns.some((c) => sameRequest(c, campaign))) {
      await tx
        .update(outreachRemovals)
        .set({ request: { campaigns: [...campaigns, campaign] }, updatedAt: new Date() })
        .where(eq(outreachRemovals.id, active.id));
    }
    return "merged";
  }
  await tx.insert(outreachRemovals).values({
    leadId,
    target: "sales_dialer",
    reason,
    requestedById,
    request: { campaigns: [campaign] },
  });
  return "queued";
}

function viewOf(row: typeof outreachRemovals.$inferSelect): OutreachRemovalView | null {
  const result = (row.result ?? {}) as { removed?: boolean; campaigns?: unknown; keptFor?: unknown };
  if (row.status === "cancelled") return null;
  // Done with nothing to remove (it was in neither place by then): nothing to say.
  if (row.status === "done" && !result.removed) return null;
  return {
    id: row.id,
    target: row.target as RemovalTarget,
    reason: row.reason as RemovalReason,
    status: row.status === "running" ? "queued" : (row.status as "queued" | "done" | "failed"),
    error: row.status === "failed" ? row.lastError : null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    campaigns: Array.isArray(result.campaigns) ? result.campaigns.filter((c): c is string => typeof c === "string") : [],
    keptFor: Array.isArray(result.keptFor) ? result.keptFor.filter((c): c is string => typeof c === "string") : [],
  };
}

/**
 * The record's and the slide-over's view of a lead's removals: per place, the
 * queued or running one if there is one, else the latest that removed
 * something or failed.
 */
export async function loadOutreachRemovals(reader: Reader, leadId: string): Promise<OutreachRemovals> {
  const rows = await reader
    .select()
    .from(outreachRemovals)
    .where(and(eq(outreachRemovals.leadId, leadId), ne(outreachRemovals.status, "cancelled")))
    .orderBy(desc(outreachRemovals.createdAt))
    .limit(20);
  const out: OutreachRemovals = { justcall: null, instantly: null, sales_dialer: null };
  for (const target of ["justcall", "instantly", "sales_dialer"] as const) {
    const mine = rows.filter((r) => r.target === target);
    const active = mine.find((r) => r.status === "queued" || r.status === "running");
    out[target] = active ? viewOf(active) : (mine.map(viewOf).find((v) => v !== null) ?? null);
  }
  return out;
}

type Scheduler = (run: () => Promise<void>) => void;

const KEY = Symbol.for("properlypr.outreachRemovalScheduler");
const holder = globalThis as unknown as { [KEY]?: Scheduler | null };

/**
 * Tests replace how the runner is started (there is no request to run
 * `after()` in); null puts `after()` back.
 */
export function setOutreachRemovalSchedulerForTests(scheduler: Scheduler | null): void {
  holder[KEY] = scheduler;
}

/**
 * Asks for the queued removals to run after the response (Next.js `after()`).
 * Call it after the commit that queued them. Outside a request (a script),
 * `after()` isn't available: the rows stay queued and the next kick, an
 * admin's Retry or "Queue removals for existing blocked leads" runs them.
 * Never throws.
 */
export function kickOutreachRemovals(): void {
  const run = async () => {
    try {
      const { runOutreachRemovals } = await import("./outreach-removals");
      await runOutreachRemovals();
    } catch (error) {
      console.error("Leaving outreach: the removal runner failed.", error);
    }
  };
  const scheduler = holder[KEY];
  if (scheduler) {
    scheduler(run);
    return;
  }
  try {
    after(run);
  } catch {
    // Not inside a request: left queued (see above).
  }
}
