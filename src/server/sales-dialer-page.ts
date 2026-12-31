import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { calls, dialerCampaignsCreated, leadDialerCampaigns, leads, organizations, users } from "@/db/schema";
import {
  callOutcome,
  DIALER_PAGE_LEAD_LIMIT,
  parseDialerCampaignParam,
  removedBucket,
  type DialerCampaignDetail,
  type DialerCampaignLead,
  type DialerCampaignList,
  type DialerCampaignSummary,
  type DialerLastCall,
  type DialerRemovedCounts,
} from "@/lib/sales-dialer-page";
import { requireUser, type CurrentUser } from "./auth";
import { displayName } from "./lead-summary";

/**
 * The Sales Dialer page (unit 2.18; done rules docs/done/sales-dialer-page.md
 * 1–4, all-features.md; docs/architecture.md "Sales Dialer page (unit 2.18)").
 *
 * - **What (rule 1).** The JustCall Sales Dialer campaigns the CRM knows
 *   about: the distinct `campaign_id`s in `lead_dialer_campaigns` (written by
 *   2.16's Add to Sales Dialer and 2.17's import, closed by 2.12's runner).
 *   Counted per lead, not per row (a lead whose phone was edited and added
 *   again has a row per number): a lead is **in it now** when it has an open
 *   row (`removed_at` null); otherwise it was **removed**, for the reason of
 *   its latest removal (`do_not_call`, `paused`, `trashed`).
 * - **Who (rule 1).** Admins: every campaign and every lead. Reps: only the
 *   leads assigned to them ("their own leads"), so only the campaigns holding
 *   at least one of them, with counts over those leads alone. Leads in Trash
 *   are counted (that is how "removed: moved to Trash" exists) but can't be
 *   opened from the page. A rep sees the newest call on their lead in Trash
 *   only if they made or took it (the Calls page's rule).
 * - **Created here (unit 3.24).** A campaign the CRM created in JustCall
 *   ("New campaign", `dialer_campaigns_created`) is listed from the moment it
 *   was created, even with no lead in it yet (or none that could be added):
 *   to admins, and to the person who created it. Once leads are in it, it is
 *   counted like any other.
 * - **Read only (rules 2 and 3).** Nothing here asks JustCall anything or
 *   writes anything; the page reads the CRM's own records.
 *
 * Every exported function that a page calls starts with `requireUser()`.
 */

type Viewer = Pick<CurrentUser, "id" | "role">;

/** The leads this person may see on this page: everything for an admin, their own leads for a rep. */
function inScope(user: Viewer): SQL | undefined {
  return user.role === "admin" ? undefined : eq(leads.assignedRepId, user.id);
}

function emptyCounts(): DialerRemovedCounts {
  return { doNotCall: 0, paused: 0, trashed: 0, other: 0 };
}

/** The campaign list (rule 1), most recently added to first. */
export async function loadDialerCampaigns(db: Database, user: Viewer): Promise<DialerCampaignList> {
  const perLead = db
    .select({
      campaignId: leadDialerCampaigns.campaignId,
      name: sql<string>`(array_agg(${leadDialerCampaigns.campaignName} order by ${leadDialerCampaigns.addedAt} desc))[1]`.as("name"),
      open: sql<boolean>`bool_or(${leadDialerCampaigns.removedAt} is null)`.as("open"),
      reason: sql<
        string | null
      >`(array_agg(${leadDialerCampaigns.removedReason} order by ${leadDialerCampaigns.removedAt} desc) filter (where ${leadDialerCampaigns.removedAt} is not null))[1]`.as(
        "reason",
      ),
      lastAdded: sql<Date>`max(${leadDialerCampaigns.addedAt})`.as("last_added"),
    })
    .from(leadDialerCampaigns)
    .innerJoin(leads, eq(leads.id, leadDialerCampaigns.leadId))
    .where(inScope(user))
    .groupBy(leadDialerCampaigns.campaignId, leadDialerCampaigns.leadId)
    .as("per_lead");

  const removedWith = (reason: string) =>
    sql<number>`count(*) filter (where not ${perLead.open} and ${perLead.reason} = ${reason})`.mapWith(Number);
  const lastAdded = sql`max(${perLead.lastAdded})`;
  const rows = await db
    .select({
      id: perLead.campaignId,
      name: sql<string>`(array_agg(${perLead.name} order by ${perLead.lastAdded} desc))[1]`,
      inNow: sql<number>`count(*) filter (where ${perLead.open})`.mapWith(Number),
      doNotCall: removedWith("do_not_call"),
      paused: removedWith("paused"),
      trashed: removedWith("trashed"),
      other: sql<number>`count(*) filter (where not ${perLead.open} and (${perLead.reason} is null or ${perLead.reason} not in ('do_not_call', 'paused', 'trashed')))`.mapWith(
        Number,
      ),
      lastAddedAt: lastAdded.mapWith(leadDialerCampaigns.addedAt),
    })
    .from(perLead)
    .groupBy(perLead.campaignId)
    .orderBy(desc(lastAdded), perLead.campaignId);

  const withLeads: (DialerCampaignSummary & { sortAt: number })[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    inNow: r.inNow,
    removed: { doNotCall: r.doNotCall, paused: r.paused, trashed: r.trashed, other: r.other },
    lastAddedAt: (r.lastAddedAt as Date).toISOString(),
    sortAt: (r.lastAddedAt as Date).getTime(),
  }));
  // Unit 3.24: campaigns the CRM created that this person may see and that hold none of their leads yet.
  const listed = new Set(withLeads.map((c) => c.id));
  const empty = (await createdCampaigns(db, user))
    .filter((c) => !listed.has(c.campaignId))
    .map((c) => ({ id: c.campaignId, name: c.name, inNow: 0, removed: emptyCounts(), lastAddedAt: null, sortAt: c.createdAt.getTime() }));
  const campaigns: DialerCampaignSummary[] = [...withLeads, ...empty]
    .sort((a, b) => b.sortAt - a.sortAt || a.id.localeCompare(b.id))
    .map((c) => ({ id: c.id, name: c.name, inNow: c.inNow, removed: c.removed, lastAddedAt: c.lastAddedAt }));

  return { forAdmin: user.role === "admin", campaigns };
}

/**
 * Unit 3.24: the campaigns the CRM created in JustCall that this person sees
 * even before a lead of theirs is in one: every one for an admin, their own
 * for a rep.
 */
async function createdCampaigns(db: Database, user: Viewer, campaignId?: string) {
  const conditions: SQL[] = [];
  if (user.role !== "admin") conditions.push(eq(dialerCampaignsCreated.createdById, user.id));
  if (campaignId) conditions.push(eq(dialerCampaignsCreated.campaignId, campaignId));
  return db
    .select({ campaignId: dialerCampaignsCreated.campaignId, name: dialerCampaignsCreated.name, createdAt: dialerCampaignsCreated.createdAt })
    .from(dialerCampaignsCreated)
    .where(conditions.length ? and(...conditions) : undefined);
}

/** The Sales Dialer page's list: the campaigns this person may see (rule 1). */
export async function listDialerCampaigns(): Promise<DialerCampaignList> {
  const user = await requireUser();
  return loadDialerCampaigns(await getDb(), user);
}

type CampaignRow = {
  leadId: string;
  campaignName: string;
  phone: string;
  addedAt: Date;
  removedAt: Date | null;
  removedReason: string | null;
  addedByName: string | null;
  addedByEmail: string | null;
  organizationId: string;
  organizationName: string;
  personName: string | null;
  status: DialerCampaignLead["status"];
  doNotCall: boolean;
  inTrash: boolean;
};

const newestFirst = (a: Date | null, b: Date | null) => (b?.getTime() ?? 0) - (a?.getTime() ?? 0);

/** One lead's rows in the campaign, as one line: in it now (an open row) or removed (its latest removal). */
function toCampaignLead(rows: CampaignRow[]): DialerCampaignLead {
  const open = rows.filter((r) => r.removedAt === null).sort((a, b) => newestFirst(a.addedAt, b.addedAt));
  let shown: CampaignRow[];
  if (open.length) {
    shown = open;
  } else {
    const removed = [...rows].sort((a, b) => newestFirst(a.removedAt, b.removedAt) || newestFirst(a.addedAt, b.addedAt));
    const latest = removed[0].removedAt!.getTime();
    shown = removed.filter((r) => r.removedAt!.getTime() === latest);
  }
  const pick = shown[0];
  return {
    leadId: pick.leadId,
    organizationId: pick.organizationId,
    organizationName: pick.organizationName,
    personName: pick.personName,
    phones: [...new Set(shown.map((r) => r.phone))],
    status: pick.status,
    doNotCall: pick.doNotCall,
    inTrash: pick.inTrash,
    addedBy: pick.addedByEmail ? displayName({ name: pick.addedByName, email: pick.addedByEmail }) : null,
    addedAt: pick.addedAt.toISOString(),
    removedAt: pick.removedAt ? pick.removedAt.toISOString() : null,
    removedReason: pick.removedAt ? pick.removedReason : null,
    lastCall: null,
  };
}

/**
 * The newest call on each lead (rule 1, "last call outcome"), newest by
 * `coalesce(started_at, created_at)` as the Calls page orders them. For a
 * rep, a lead in Trash shows only a call they made or took themselves.
 */
async function lastCalls(db: Database, user: Viewer, shown: DialerCampaignLead[]): Promise<Map<string, DialerLastCall>> {
  const all = shown.filter((l) => user.role === "admin" || !l.inTrash).map((l) => l.leadId);
  const ownCallsOnly = shown.filter((l) => user.role !== "admin" && l.inTrash).map((l) => l.leadId);
  const conditions: SQL[] = [];
  if (all.length) conditions.push(inArray(calls.leadId, all));
  if (ownCallsOnly.length) conditions.push(and(inArray(calls.leadId, ownCallsOnly), eq(calls.agentUserId, user.id))!);
  const result = new Map<string, DialerLastCall>();
  if (!conditions.length) return result;
  const rows = await db
    .selectDistinctOn([calls.leadId], {
      leadId: calls.leadId,
      disposition: calls.disposition,
      missed: calls.missed,
      callType: calls.callType,
      missedReason: calls.missedReason,
      startedAt: calls.startedAt,
      createdAt: calls.createdAt,
    })
    .from(calls)
    .where(or(...conditions))
    .orderBy(calls.leadId, sql`coalesce(${calls.startedAt}, ${calls.createdAt}) desc`, desc(calls.id));
  for (const r of rows) {
    if (!r.leadId) continue;
    result.set(r.leadId, { outcome: callOutcome(r), at: (r.startedAt ?? r.createdAt).toISOString() });
  }
  return result;
}

/**
 * One campaign with its leads (rule 1), or null when this person may see no
 * lead in it (an admin: the CRM has no row for it; a rep: none of their own
 * leads is in it), so its name isn't shown either. Unit 3.24: a campaign the
 * CRM created is shown, empty, to admins and to the person who created it.
 */
export async function loadDialerCampaign(db: Database, user: Viewer, campaignId: string): Promise<DialerCampaignDetail | null> {
  const rows: CampaignRow[] = await db
    .select({
      leadId: leadDialerCampaigns.leadId,
      campaignName: leadDialerCampaigns.campaignName,
      phone: leadDialerCampaigns.phone,
      addedAt: leadDialerCampaigns.addedAt,
      removedAt: leadDialerCampaigns.removedAt,
      removedReason: leadDialerCampaigns.removedReason,
      addedByName: users.name,
      addedByEmail: users.email,
      organizationId: organizations.id,
      organizationName: organizations.name,
      personName: leads.personName,
      status: leads.status,
      doNotCall: leads.doNotCall,
      inTrash: sql<boolean>`(${leads.deletedAt} is not null or ${organizations.deletedAt} is not null)`.mapWith(Boolean),
    })
    .from(leadDialerCampaigns)
    .innerJoin(leads, eq(leads.id, leadDialerCampaigns.leadId))
    .innerJoin(organizations, eq(organizations.id, leads.organizationId))
    .leftJoin(users, eq(users.id, leadDialerCampaigns.addedById))
    .where(and(eq(leadDialerCampaigns.campaignId, campaignId), inScope(user)));
  if (!rows.length) {
    // Unit 3.24: a campaign the CRM created, with no lead of this person's in it yet.
    const [created] = await createdCampaigns(db, user, campaignId);
    if (!created) return null;
    return {
      campaign: { id: campaignId, name: created.name, inNow: 0, removed: emptyCounts(), lastAddedAt: null },
      inNow: [],
      removed: [],
      limit: DIALER_PAGE_LEAD_LIMIT,
    };
  }

  const byLead = new Map<string, CampaignRow[]>();
  for (const row of rows) byLead.set(row.leadId, [...(byLead.get(row.leadId) ?? []), row]);
  const lines = [...byLead.values()].map(toCampaignLead);
  const byName = (a: DialerCampaignLead, b: DialerCampaignLead) => a.organizationName.localeCompare(b.organizationName);
  const inNow = lines
    .filter((l) => l.removedAt === null)
    .sort((a, b) => newestFirst(new Date(a.addedAt), new Date(b.addedAt)) || byName(a, b));
  const removed = lines
    .filter((l) => l.removedAt !== null)
    .sort((a, b) => newestFirst(new Date(a.removedAt!), new Date(b.removedAt!)) || byName(a, b));

  const counts = emptyCounts();
  for (const l of removed) counts[removedBucket(l.removedReason)]++;
  const latest = [...rows].sort((a, b) => newestFirst(a.addedAt, b.addedAt))[0];
  const campaign: DialerCampaignSummary = {
    id: campaignId,
    name: latest.campaignName,
    inNow: inNow.length,
    removed: counts,
    lastAddedAt: latest.addedAt.toISOString(),
  };

  const shownNow = inNow.slice(0, DIALER_PAGE_LEAD_LIMIT);
  const shownRemoved = removed.slice(0, DIALER_PAGE_LEAD_LIMIT);
  const last = await lastCalls(db, user, [...shownNow, ...shownRemoved]);
  const withCall = (l: DialerCampaignLead): DialerCampaignLead => ({ ...l, lastCall: last.get(l.leadId) ?? null });
  return { campaign, inNow: shownNow.map(withCall), removed: shownRemoved.map(withCall), limit: DIALER_PAGE_LEAD_LIMIT };
}

/** One campaign on the Sales Dialer page, or null when it isn't this person's to see (rule 1). */
export async function getDialerCampaign(campaignId: string): Promise<DialerCampaignDetail | null> {
  const user = await requireUser();
  const id = parseDialerCampaignParam(campaignId);
  if (!id) return null;
  return loadDialerCampaign(await getDb(), user, id);
}
