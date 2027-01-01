import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { instantlyCampaignReps, leadCampaigns, leads, organizations, users } from "@/db/schema";
import {
  campaignAddLine,
  campaignStatusLabel,
  canSeeCampaign,
  INSTANTLY_ADD_LIMIT,
  type CampaignAssignments,
  type CampaignAssignmentView,
  type CampaignChoices,
  type InstantlyAddItem,
  type InstantlyAddResult,
  type InstantlySkipReason,
} from "@/lib/instantly-campaigns";
import type { LeadSummary } from "@/lib/lead-types";
import { isUuid } from "@/lib/lead-query";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { requireAdmin, requireUser, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import {
  AddressUnsubscribedError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotConfiguredError,
  NotFoundError,
  OutreachPausedError,
} from "./errors";
import {
  INSTANTLY_NOT_CONFIGURED_MESSAGE,
  InstantlyApiError,
  type InstantlyCampaign,
  type InstantlyClient,
  type InstantlyLeadInput,
} from "./instantly-api";
import { currentInstantlyClient } from "./instantly-settings";
import { canViewLead } from "./lead-access";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { displayName } from "./lead-summary";
import {
  assertAddressEmailable,
  assertAddressNotUnsubscribed,
  assertEmailAllowed,
  EMAIL_NOT_ALLOWED_MESSAGE,
  emailKey,
  outreachBlocks,
  unsubscribedAddresses,
} from "./outreach";

/**
 * Instantly campaigns (unit 2.8; done rules instantly.md 1, 4, 6, 7 and
 * all-features.md 2 and 5; docs/architecture.md, "Add to Instantly campaign").
 *
 * Instantly sends the campaign email; the CRM decides who may be added.
 *
 * - Settings → Instantly, Campaigns (admins only, `requireAdmin()`): the
 *   workspace's campaigns from Instantly with the reps assigned to each
 *   (`instantly_campaign_reps`), and changing them.
 * - Who sees which campaign (`canSeeCampaign`): admins every campaign; a rep
 *   exactly the campaigns assigned to them, shared or individual.
 * - "Add to Instantly campaign" (record, slide-over, bulk bar):
 *   `addLeadsToInstantlyCampaign`. A rep may add only leads they can see to
 *   campaigns assigned to them; admins any lead to any campaign. Each lead is
 *   added in its own transaction that locks the lead row `FOR UPDATE` and,
 *   before Instantly is asked anything, runs `assertEmailAllowed` (do not
 *   call, outreach paused, Trash, do not email, Email allowed = No) and
 *   `assertAddressNotUnsubscribed` (the address unsubscribed on another lead,
 *   Trash included), then (unit 8.6) `assertAddressEmailable` as a new email
 *   runs it: another lead with the address that is do not call or paused
 *   (Trash included), or whose Email allowed is No, refuses it
 *   (`address_stopped`). Then `POST /leads/add` with that one lead; the result is
 *   recorded in `lead_campaigns`, with an `instantly_campaign_add` timeline
 *   row by the person (status, rep and do-not-call untouched), and
 *   `lead.changed` is published after the commit.
 */

/** How long one run may keep adding before it stops (Instantly's rate limit can slow it). Like Export's. */
export const INSTANTLY_ADD_TIME_BUDGET_MS = 120_000;
/** How long the screens wait for Instantly's list of campaigns. */
const LIST_WAIT_MS = 6_000;
const CAMPAIGN_ID = /^[0-9a-f-]{8,64}$/i;

interface Deps {
  /** For tests: the Instantly client to use instead of the screens' one. */
  client?: InstantlyClient | null;
  /** For tests: milliseconds since the epoch. */
  now?: () => number;
}

function requireClient(client: InstantlyClient | null): InstantlyClient {
  if (!client) throw new NotConfiguredError(INSTANTLY_NOT_CONFIGURED_MESSAGE);
  return client;
}

function messageOf(error: unknown): string {
  return error instanceof InstantlyApiError ? error.message : "Instantly couldn't be reached.";
}

/** Instantly's campaign list, or the error to show; waits at most a few seconds (screens). */
async function listCampaignsForScreen(client: InstantlyClient): Promise<{ campaigns: InstantlyCampaign[] | null; error: string | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new InstantlyApiError("timeout", `Instantly didn't answer within ${LIST_WAIT_MS / 1000} seconds.`)),
      LIST_WAIT_MS,
    );
  });
  try {
    return { campaigns: await Promise.race([client.listCampaigns(), tooSlow]), error: null };
  } catch (error) {
    return { campaigns: null, error: messageOf(error) };
  } finally {
    clearTimeout(timer);
  }
}

type AssignmentRow = { campaignId: string; campaignName: string; userId: string; name: string };

async function loadAssignments(db: Database, campaignIds?: string[]): Promise<AssignmentRow[]> {
  const rows = await db
    .select({
      campaignId: instantlyCampaignReps.campaignId,
      campaignName: instantlyCampaignReps.campaignName,
      userId: instantlyCampaignReps.userId,
      userName: users.name,
      userEmail: users.email,
    })
    .from(instantlyCampaignReps)
    .innerJoin(users, eq(instantlyCampaignReps.userId, users.id))
    .where(campaignIds ? inArray(instantlyCampaignReps.campaignId, campaignIds) : undefined)
    .orderBy(asc(users.name), asc(users.email));
  return rows.map((r) => ({
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    userId: r.userId,
    name: displayName({ name: r.userName, email: r.userEmail }) ?? r.userEmail,
  }));
}

function byCampaign(rows: AssignmentRow[]): Map<string, AssignmentRow[]> {
  const out = new Map<string, AssignmentRow[]>();
  for (const row of rows) out.set(row.campaignId, [...(out.get(row.campaignId) ?? []), row]);
  return out;
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en", { sensitivity: "base" });

// --- Settings → Instantly: Campaigns (admins) ------------------------------------------

/**
 * The workspace's campaigns from Instantly with the reps assigned to each,
 * and the approved reps an admin may assign. Campaigns with reps that
 * Instantly no longer lists are shown too (marked), so they can be cleared.
 */
export async function getCampaignAssignments(deps: Deps = {}): Promise<CampaignAssignments> {
  await requireAdmin();
  const db = await getDb();
  const client = deps.client === undefined ? currentInstantlyClient() : deps.client;
  const [assigned, reps, remote] = await Promise.all([
    loadAssignments(db),
    approvedReps(db),
    client ? listCampaignsForScreen(client) : Promise.resolve({ campaigns: null, error: INSTANTLY_NOT_CONFIGURED_MESSAGE }),
  ]);
  const grouped = byCampaign(assigned);
  const view = (
    id: string,
    name: string,
    status: number | null,
    inInstantly: boolean,
    sending?: Pick<InstantlyCampaign, "mailboxes" | "mailboxesByTag">,
  ): CampaignAssignmentView => ({
    id,
    name,
    statusLabel: inInstantly && remote.campaigns ? campaignStatusLabel(status) : "Unknown status",
    reps: (grouped.get(id) ?? []).map((r) => ({ id: r.userId, name: r.name })),
    inInstantly,
    // Unit 2.9: the mailboxes it sends from (and replies go out from), when Instantly listed them.
    ...(sending?.mailboxes ? { mailboxes: sending.mailboxes } : {}),
    ...(sending?.mailboxesByTag ? { mailboxesByTag: true } : {}),
  });
  const campaigns: CampaignAssignmentView[] = (remote.campaigns ?? []).map((c) => view(c.id, c.name, c.status, true, c));
  const listed = new Set(campaigns.map((c) => c.id));
  for (const [id, rows] of grouped) {
    if (!listed.has(id)) campaigns.push(view(id, rows[0].campaignName, null, remote.campaigns === null));
  }
  campaigns.sort(byName);
  return { campaigns, reps, error: remote.error };
}

async function approvedReps(db: Database): Promise<{ id: string; name: string }[]> {
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.status, "approved"), eq(users.role, "rep")))
    .orderBy(asc(users.name), asc(users.email));
  return rows.map((r) => ({ id: r.id, name: displayName(r) ?? r.email }));
}

/**
 * Sets exactly which reps a campaign is assigned to (zero, one or several).
 * Only approved reps may be assigned. Assigning anyone needs the campaign to
 * be in Instantly (its name is kept with the assignment); clearing every rep
 * works even when Instantly no longer has it.
 */
export async function setCampaignReps(campaignId: string, userIds: string[], deps: Deps = {}): Promise<CampaignAssignmentView> {
  const admin = await requireAdmin();
  if (typeof campaignId !== "string" || !CAMPAIGN_ID.test(campaignId)) throw new NotFoundError("That campaign isn't in Instantly.");
  if (!Array.isArray(userIds) || userIds.length > 100 || userIds.some((id) => typeof id !== "string" || !isUuid(id))) {
    throw new InvalidInputError("Choose reps from the list.");
  }
  const wanted = [...new Set(userIds)];
  const db = await getDb();

  let name: string | null = null;
  let status: number | null = null;
  if (wanted.length) {
    const reps = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, wanted), eq(users.status, "approved"), eq(users.role, "rep")));
    if (reps.length !== wanted.length) throw new InvalidInputError("Only approved reps can be given a campaign.");
    const client = requireClient(deps.client === undefined ? currentInstantlyClient() : deps.client);
    // Outside any transaction: a slow Instantly never holds a lock.
    const found = (await client.listCampaigns()).find((c) => c.id === campaignId);
    if (!found) throw new NotFoundError("That campaign isn't in Instantly any more.");
    name = found.name;
    status = found.status;
  }

  await db.transaction(async (tx) => {
    const had = await tx
      .select({ userId: instantlyCampaignReps.userId })
      .from(instantlyCampaignReps)
      .where(eq(instantlyCampaignReps.campaignId, campaignId));
    const was = had.map((r) => r.userId).sort();
    const now = name ? [...wanted].sort() : [];
    // Unit 6.3: the campaign's reps as they were and are (ids; the Users page names them).
    if (was.join(",") !== now.join(",")) {
      await audit(tx, {
        actor: admin,
        action: "settings.campaign_reps_changed",
        target: { type: "instantly_campaign", id: campaignId, label: name ?? "Instantly campaign" },
        before: { repIds: was },
        after: { repIds: now },
      });
    }
    await tx
      .delete(instantlyCampaignReps)
      .where(
        and(
          eq(instantlyCampaignReps.campaignId, campaignId),
          wanted.length ? notInArray(instantlyCampaignReps.userId, wanted) : undefined,
        ),
      );
    if (!wanted.length || !name) return;
    await tx
      .insert(instantlyCampaignReps)
      .values(wanted.map((userId) => ({ campaignId, campaignName: name!, userId, assignedById: admin.id })))
      .onConflictDoNothing({ target: [instantlyCampaignReps.campaignId, instantlyCampaignReps.userId] });
    await tx
      .update(instantlyCampaignReps)
      .set({ campaignName: name, updatedAt: new Date() })
      .where(eq(instantlyCampaignReps.campaignId, campaignId));
  });

  const reps = (await loadAssignments(db, [campaignId])).map((r) => ({ id: r.userId, name: r.name }));
  return {
    id: campaignId,
    name: name ?? "Campaign",
    statusLabel: name ? campaignStatusLabel(status) : "Unknown status",
    reps,
    inInstantly: name !== null,
  };
}

// --- The picker ----------------------------------------------------------------------------

/**
 * The campaigns this person may add leads to, from Instantly's list (so names
 * and statuses are current and deleted campaigns drop out): admins every
 * campaign, a rep the ones assigned to them. Each says who it is assigned to,
 * so a rep sees which campaigns are shared and with whom.
 */
export async function getCampaignChoices(deps: Deps = {}): Promise<CampaignChoices> {
  const user = await requireUser();
  const client = requireClient(deps.client === undefined ? currentInstantlyClient() : deps.client);
  const db = await getDb();
  const [remote, assigned] = await Promise.all([listCampaignsForScreen(client), loadAssignments(db)]);
  const forAdmin = user.role === "admin";
  if (!remote.campaigns) return { campaigns: [], error: remote.error, forAdmin };
  const grouped = byCampaign(assigned);
  const campaigns = remote.campaigns
    .filter((c) => canSeeCampaign(user, (grouped.get(c.id) ?? []).map((r) => r.userId)))
    .map((c) => {
      const rows = grouped.get(c.id) ?? [];
      return {
        id: c.id,
        name: c.name,
        statusLabel: campaignStatusLabel(c.status),
        assignedNames: rows.map((r) => r.name),
        shared: rows.length >= 2,
      };
    })
    .sort(byName);
  return { campaigns, error: null, forAdmin };
}

// --- Add to Instantly campaign -----------------------------------------------------------------

/** The lead as it is sent to Instantly. */
export interface CampaignLeadSource {
  organizationId: string;
  organizationName: string;
  domain: string | null;
  personName: string | null;
  phone: string | null;
  workingEmail: string;
  status: LeadStatus;
}

/**
 * Exactly what the CRM sends to Instantly for a lead (docs/architecture.md,
 * "Add to Instantly campaign"):
 * - email: the working email (never the published email candidate);
 * - first and last name: the CRM's "Person name" (first word, then the rest);
 *   without one, the organization's name as the first name and no last name
 *   (as Export to JustCall does);
 * - company_name: the organization's name; phone: `+1` and the ten digits,
 *   if any; website: the organization's domain, if any;
 * - custom_variables: `crm_link` (the record's URL, when the server knows
 *   its public address) and `crm_status` (the status's label).
 * Nothing else.
 */
export function instantlyLeadFor(lead: CampaignLeadSource, baseUrl: string | null): InstantlyLeadInput {
  const person = tidy(lead.personName);
  const organization = tidy(lead.organizationName);
  let firstName = organization;
  let lastName = "";
  if (person) {
    const space = person.indexOf(" ");
    firstName = space === -1 ? person : person.slice(0, space);
    lastName = space === -1 ? "" : person.slice(space + 1);
  }
  const customVariables: Record<string, string> = {};
  if (baseUrl) customVariables.crm_link = `${baseUrl.replace(/\/+$/, "")}/organizations/${lead.organizationId}`;
  customVariables.crm_status = statusLabel(lead.status);
  return {
    email: lead.workingEmail.trim(),
    firstName,
    lastName,
    companyName: organization,
    phone: lead.phone ? `+1${lead.phone}` : null,
    website: tidy(lead.domain) || null,
    customVariables,
  };
}

/** One line, single spaces, at most 200 characters. */
function tidy(text: string | null | undefined): string {
  const out = (text ?? "").replace(/\s+/g, " ").trim();
  return out.length > 200 ? out.slice(0, 200).trim() : out;
}

class NoEmailError extends Error {}
/** Instantly didn't add it for a reason of its own (block list, invalid address). */
class InstantlySkipError extends Error {
  constructor(readonly reason: InstantlySkipReason) {
    super(reason);
  }
}

/** A refused key, a plan problem or Instantly's rate limit: nothing after it would work either. */
function stopsRun(error: InstantlyApiError): boolean {
  return error.kind === "auth" || error.kind === "plan" || error.kind === "rate_limited";
}

/**
 * Adds the selected leads to one Instantly campaign (see the module comment).
 * At most INSTANTLY_ADD_LIMIT per request; the result lists every selected lead.
 */
export async function addLeadsToInstantlyCampaign(
  leadIds: string[],
  campaignId: string,
  options: { baseUrl?: string | null } = {},
  deps: Deps = {},
): Promise<InstantlyAddResult> {
  const user = await requireUser();
  if (!Array.isArray(leadIds) || leadIds.length === 0) throw new InvalidInputError("Select at least one lead to add.");
  const ids = [...new Set(leadIds.filter((id) => typeof id === "string"))];
  if (ids.length > INSTANTLY_ADD_LIMIT) {
    throw new InvalidInputError(
      `You selected ${ids.length} leads. One run adds up to ${INSTANTLY_ADD_LIMIT} to a campaign; select fewer and add the rest after.`,
    );
  }
  if (typeof campaignId !== "string" || !CAMPAIGN_ID.test(campaignId)) throw new InvalidInputError("Choose a campaign from the list.");
  const client = requireClient(deps.client === undefined ? currentInstantlyClient() : deps.client);
  const now = deps.now ?? Date.now;
  const started = now();
  const baseUrl = options.baseUrl?.trim() || null;
  const db = await getDb();

  // A rep may add only to the campaigns assigned to them (shared or individual); admins to any.
  if (user.role !== "admin") {
    const [mine] = await db
      .select({ id: instantlyCampaignReps.id })
      .from(instantlyCampaignReps)
      .where(and(eq(instantlyCampaignReps.campaignId, campaignId), eq(instantlyCampaignReps.userId, user.id)))
      .limit(1);
    if (!mine) {
      throw new ForbiddenError("That campaign isn't assigned to you. An admin assigns campaigns on Settings → Instantly.");
    }
  }

  // What the person may see of the selection, and why the CRM won't email any of it.
  const valid = ids.filter(isUuid);
  const rows = valid.length
    ? await db
        .select({
          id: leads.id,
          organizationName: organizations.name,
          assignedRepId: leads.assignedRepId,
          workingEmail: leads.workingEmail,
          emailAllowed: leads.emailAllowed,
          doNotEmail: leads.doNotEmail,
          deletedAt: leads.deletedAt,
          orgDeletedAt: organizations.deletedAt,
        })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(inArray(leads.id, valid))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const blocks = await outreachBlocks(db, ids);
  const unsubscribed = await unsubscribedAddresses(
    db,
    rows.map((r) => r.workingEmail),
  );

  const items = new Map<string, InstantlyAddItem>();
  const skip = (leadId: string, organizationName: string | null, reason: InstantlySkipReason, message: string | null = null) =>
    items.set(leadId, { leadId, organizationName, outcome: "skipped", reason, message });
  const toSend: { id: string; name: string }[] = [];

  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) {
      skip(id, null, "not_visible");
      continue;
    }
    const block = blocks.get(id);
    const email = emailKey(row.workingEmail);
    if (block === "not_found") skip(id, null, "not_visible");
    else if (block === "do_not_call") skip(id, row.organizationName, "do_not_call");
    else if (block === "dnc_phone_review") skip(id, row.organizationName, "paused");
    else if (row.doNotEmail) skip(id, row.organizationName, "do_not_email");
    else if (row.emailAllowed === "no") skip(id, row.organizationName, "email_not_allowed");
    else if (!email) skip(id, row.organizationName, "no_email");
    else if (unsubscribed.has(email)) skip(id, row.organizationName, "address_unsubscribed");
    // Unit 8.6: the same answer the lock gives below, so the result lists it without Instantly being asked anything.
    else {
      const refused = await addressRefusal(db, email);
      if (refused) skip(id, row.organizationName, refused);
      else toSend.push({ id, name: row.organizationName });
    }
  }

  let campaign: InstantlyCampaign | null = null;
  const added: LeadSummary[] = [];
  let stopped: string | null = null;
  for (const { id, name } of toSend) {
    if (!stopped && now() - started > INSTANTLY_ADD_TIME_BUDGET_MS) {
      stopped = `The run stopped after ${Math.round(INSTANTLY_ADD_TIME_BUDGET_MS / 60_000)} minutes (Instantly's rate limit slows large runs). Select the leads not added and add them again.`;
    }
    // The campaign is looked up once, just before the first lead that may be added.
    if (!stopped && !campaign) {
      try {
        campaign = (await client.listCampaigns()).find((c) => c.id === campaignId) ?? null;
        if (!campaign) stopped = "That campaign isn't in Instantly any more. Choose another.";
      } catch (error) {
        stopped = messageOf(error);
      }
    }
    if (stopped || !campaign) {
      skip(id, name, "not_sent", stopped);
      continue;
    }
    try {
      const { lead, outcome } = await addOne(db, user, id, campaign, client, baseUrl);
      if (lead) added.push(lead);
      items.set(id, { leadId: id, organizationName: lead?.organizationName ?? name, outcome, reason: null, message: null });
    } catch (error) {
      if (error instanceof OutreachPausedError) skip(id, name, "paused");
      else if (error instanceof DoNotCallError) skip(id, name, "do_not_call");
      else if (error instanceof AddressUnsubscribedError) skip(id, name, "address_unsubscribed");
      else if (error instanceof DoNotEmailError) skip(id, name, error.message === EMAIL_NOT_ALLOWED_MESSAGE ? "email_not_allowed" : "do_not_email");
      else if (error instanceof NotFoundError || error instanceof ForbiddenError) skip(id, null, "not_visible");
      else if (error instanceof NoEmailError) skip(id, name, "no_email");
      else if (error instanceof InstantlySkipError) skip(id, name, error.reason);
      else if (error instanceof InstantlyApiError) {
        skip(id, name, "instantly_error", error.message);
        if (stopsRun(error)) stopped = error.message;
      } else {
        console.error("Add to Instantly campaign failed for a lead", error instanceof Error ? error.message : error);
        skip(id, name, "instantly_error", "Something went wrong on the CRM's side; nothing was saved for this lead.");
      }
    }
  }

  const list = ids.map((id) => items.get(id)!);
  return {
    campaignId,
    campaignName: campaign?.name ?? null,
    items: list,
    added: list.filter((i) => i.outcome === "added").length,
    already: list.filter((i) => i.outcome === "already").length,
    skipped: list.filter((i) => i.outcome === "skipped").length,
    stopped,
    leads: added,
  };
}

/**
 * One lead, in its own transaction: lock the lead, check the person, the
 * email guard and the address under the lock, then ask Instantly, then
 * record it (`lead_campaigns` and the timeline). If Instantly fails, the
 * transaction rolls back and nothing is stored. Publishes `lead.changed`
 * after the commit.
 */
async function addOne(
  db: Database,
  user: CurrentUser,
  leadId: string,
  campaign: InstantlyCampaign,
  client: InstantlyClient,
  baseUrl: string | null,
): Promise<{ lead: LeadSummary | null; outcome: "added" | "already" }> {
  // Wait out the CRM's own spacing of Instantly requests before locking the
  // lead, so other writes to it (the webhook's events, an edit) aren't held up
  // by that wait. A 429 from Instantly itself is still waited out (and
  // retried) inside the transaction below, with the lead locked: see
  // `request()` in instantly-api.ts and "Known limits" in architecture.md.
  await client.ready();
  const { applied, outcome } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        organizationId: leads.organizationId,
        organizationName: organizations.name,
        domain: organizations.domain,
        personName: leads.personName,
        phone: leads.phone,
        workingEmail: leads.workingEmail,
        status: leads.status,
        assignedRepId: leads.assignedRepId,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) throw new NotFoundError();
    // The guards (done rules all-features 2 and 5, instantly 1 and 4), under the lead's lock,
    // before Instantly is asked anything: do not call, paused, Trash, do not email, Email allowed = No...
    await assertEmailAllowed(tx, leadId);
    const email = emailKey(row.workingEmail);
    if (!email || !row.workingEmail) throw new NoEmailError();
    // ...and an address that unsubscribed on another lead (Trash included).
    await assertAddressNotUnsubscribed(tx, email);
    // ...and (unit 8.6) an address another lead may not be contacted at (`addressRefusal`).
    const refused = await addressRefusal(tx, email);
    if (refused) throw new InstantlySkipError(refused);

    const sent = await client.addLeadToCampaign({
      campaignId: campaign.id,
      lead: instantlyLeadFor({ ...row, workingEmail: row.workingEmail }, baseUrl),
      idempotencyKey: `properlypr-${leadId}-${randomUUID()}`,
    });
    if (sent.outcome === "blocklisted") throw new InstantlySkipError("instantly_blocklist");
    if (sent.outcome === "invalid_email") throw new InstantlySkipError("instantly_invalid");
    // `skipped` only follows a skip_if flag, which the CRM doesn't send: treat it as already there.
    const result: "added" | "already" = sent.outcome === "added" ? "added" : "already";

    const open = await openCampaignRow(tx, leadId, campaign.id);
    if (result === "already" && open) return { applied: null, outcome: result };
    const at = new Date();
    if (open) {
      // The CRM had it as in the campaign, but Instantly added it again (it was taken out there).
      await tx
        .update(leadCampaigns)
        .set({
          campaignName: campaign.name,
          email: row.workingEmail.trim(),
          instantlyLeadId: sent.outcome === "added" ? sent.id : null,
          addedById: user.id,
          addedAt: at,
          updatedAt: at,
        })
        .where(eq(leadCampaigns.id, open));
    } else {
      await tx.insert(leadCampaigns).values({
        leadId,
        campaignId: campaign.id,
        campaignName: campaign.name,
        email: row.workingEmail.trim(),
        instantlyLeadId: sent.outcome === "added" ? sent.id : null,
        addedById: user.id,
        addedAt: at,
      });
    }
    // Done rule instantly.md 6: the timeline names the campaign and who did it; nothing else
    // about the lead changes (no status, rep or do-not-call: `set` is empty).
    const note =
      result === "added"
        ? campaignAddLine(campaign.name, false)
        : `${campaignAddLine(campaign.name, true)}\nInstantly already had it in this campaign; the CRM shows it from now on.`;
    const applied = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
      set: {},
      history: { kind: "instantly_campaign_add", fromStatus: lead.status, toStatus: lead.status, source: "manual", note },
    }));
    return { applied, outcome: result };
  });
  if (!applied) return { lead: null, outcome };
  // Committed: the lead is in the campaign and the CRM has recorded it. If
  // the summary can't be read back (moved to Trash a moment later), it still
  // counts; open screens catch up on their next refresh.
  try {
    const written = await publishAppliedChange(db, user, leadId, applied);
    return { lead: written.lead, outcome };
  } catch (error) {
    console.error("Add to Instantly campaign: saved, but the change wasn't published", error instanceof Error ? error.message : error);
    return { lead: null, outcome };
  }
}

/**
 * Unit 8.6 (rep-workflow-fixes.md 6B): `address_stopped` when another lead with this address may not be
 * contacted (do not call or paused, Trash included; Email allowed No), by the address check a new email from
 * the CRM makes (`assertAddressEmailable`, as `sendLeadEmail` runs it), so a reimported organization with a
 * stopped contact's address is never enrolled; `address_unsubscribed` for an unsubscribe found on the way;
 * else null. Called once the lead itself has passed its own checks, so a refusal is always about another
 * lead. In a transaction, those leads' rows stay locked FOR SHARE until it ends, so none can be marked meanwhile.
 */
async function addressRefusal(reader: Database | Tx, email: string): Promise<"address_stopped" | "address_unsubscribed" | null> {
  try {
    await assertAddressEmailable(reader, email, { ignoreTrash: true });
    return null;
  } catch (error) {
    if (error instanceof AddressUnsubscribedError) return "address_unsubscribed";
    if (error instanceof DoNotCallError || error instanceof OutreachPausedError || error instanceof DoNotEmailError) return "address_stopped";
    throw error;
  }
}

async function openCampaignRow(tx: Tx, leadId: string, campaignId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: leadCampaigns.id })
    .from(leadCampaigns)
    .where(and(eq(leadCampaigns.leadId, leadId), eq(leadCampaigns.campaignId, campaignId), isNull(leadCampaigns.removedAt)))
    .limit(1);
  return row?.id ?? null;
}
