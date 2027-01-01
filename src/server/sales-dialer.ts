import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { dialerCampaignsCreated, leadDialerCampaigns, leads, organizations } from "@/db/schema";
import type { LeadSummary } from "@/lib/lead-types";
import { isUuid } from "@/lib/lead-query";
import { isOneOfTheirEmails } from "@/lib/user-emails";
import {
  canUseDialerCampaign,
  DIALER_CAMPAIGN_CACHE_MS,
  dialerCampaignAddLine,
  isActiveDialerCampaign,
  NEW_DIALER_CAMPAIGN_NAME_MAX,
  SALES_DIALER_ADD_LIMIT,
  type DialerAddItem,
  type DialerAddResult,
  type DialerCampaignChoices,
  type DialerCampaignCreation,
  type DialerSkipReason,
} from "@/lib/sales-dialer";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import { DoNotCallError, ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError, OutreachPausedError } from "./errors";
import { JustCallApiError, justCallClientFromEnv, NOT_CONFIGURED_MESSAGE, type DialerCampaign, type JustCallClient } from "./justcall-api";
import { exportOne, NoPhoneError } from "./justcall-export";
import { canViewLead } from "./lead-access";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { assertOutreachAllowed, outreachBlocks } from "./outreach";

/**
 * "Add to Sales Dialer" (unit 2.16; done rules docs/done/sales-dialer.md 1–6,
 * all-features.md 2 and 5; docs/architecture.md, "Sales Dialer campaigns").
 *
 * Export to JustCall (unit 2.4) makes a JustCall contact; a Sales Dialer
 * campaign only dials the contacts added to it, and Sales Dialer keeps its
 * own contacts (none of a live campaign's contacts had a JustCall contact
 * with its number, checked read-only 2026-12-30). So this adds the lead's
 * number to the campaign the person picks, after exporting it first if it
 * isn't in JustCall yet (the export's own code, `exportOne`, with all its
 * refusals).
 *
 * - Which campaigns (rule 2): JustCall's active campaigns, read from JustCall
 *   (cached for a minute on this server), an admin every one, a rep the ones
 *   whose assigned agents (`assigned_to_id.team_members[].email`) include
 *   their sign-in email. A rep naming another campaign is refused for the
 *   whole request before anything is read or sent.
 * - Refusals (rule 3): do not call, paused by a `dnc_phone` item, in Trash,
 *   no phone. Sorted on the selection, then checked again with the lead row
 *   locked `FOR UPDATE` (`assertOutreachAllowed`), before JustCall is asked
 *   anything about it; the export does the same in its own transaction.
 * - Already there (rule 3): JustCall is asked which campaigns have the
 *   number; if the campaign is one, nothing is sent and it is "already there".
 * - Recorded: `lead_dialer_campaigns`, a `dialer_campaign_added` timeline row
 *   by the person (status, rep and do not call untouched), `lead.changed`.
 * - Bulk (rule 6): one lead at a time; a refused key or JustCall's rate
 *   limit stops the run, so does a two-minute budget, like Export.
 * - Removal (rule 4) is unit 2.12's runner, target `sales_dialer`
 *   (src/server/outreach-removals.ts).
 */

/** How long one run may keep adding before it stops. Like Export's. */
export const SALES_DIALER_TIME_BUDGET_MS = 120_000;
/** How long the picker waits for JustCall's list of campaigns. */
const LIST_WAIT_MS = 6_000;
const CAMPAIGN_ID = /^\d{1,15}$/;

interface Deps {
  /** For tests: the JustCall client to use instead of one built from the environment. */
  client?: JustCallClient | null;
  /** For tests: milliseconds since the epoch. */
  now?: () => number;
}

// --- The campaign list, cached briefly ---------------------------------------------------

const CACHE_KEY = Symbol.for("properlypr.dialerCampaignCache");
type CampaignCache = { at: number; campaigns: DialerCampaign[] | null; pending: Promise<DialerCampaign[]> | null };
const cacheHolder = globalThis as unknown as { [CACHE_KEY]?: CampaignCache };

function cache(): CampaignCache {
  return (cacheHolder[CACHE_KEY] ??= { at: 0, campaigns: null, pending: null });
}

/** Forgets the cached campaign list (tests, and the e2e fake when it changes its campaigns). */
export function resetDialerCampaignCache(): void {
  cacheHolder[CACHE_KEY] = { at: 0, campaigns: null, pending: null };
}

/**
 * JustCall's active Sales Dialer campaigns, read at most once a minute per
 * server (done rule 2: "comes from JustCall each time (cached briefly)").
 * `fresh` reads again whatever the cache says. Two reads at once share one request.
 */
async function activeCampaigns(client: JustCallClient, now: () => number, { fresh = false } = {}): Promise<DialerCampaign[]> {
  const c = cache();
  if (!fresh && c.campaigns && now() - c.at < DIALER_CAMPAIGN_CACHE_MS) return c.campaigns;
  if (c.pending) return c.pending;
  const pending = client
    .listDialerCampaigns()
    .then((campaigns) => {
      const current = cache();
      current.campaigns = campaigns;
      current.at = now();
      return campaigns;
    })
    .finally(() => {
      cache().pending = null;
    });
  c.pending = pending;
  return pending;
}

/**
 * The active campaign with this id from JustCall's (cached) list, or null.
 * Not in the cached list: perhaps created a moment ago, so the list is read
 * again once. Throws `JustCallApiError` when JustCall can't be read. Unit 2.17
 * (the campaign import) uses it too.
 */
export async function findActiveDialerCampaign(
  client: JustCallClient,
  campaignId: string,
  now: () => number = Date.now,
): Promise<DialerCampaign | null> {
  const cached = (await activeCampaigns(client, now)).find((c) => c.id === campaignId);
  if (cached) return cached;
  return (await activeCampaigns(client, now, { fresh: true })).find((c) => c.id === campaignId) ?? null;
}

function messageOf(error: unknown): string {
  return error instanceof JustCallApiError ? dialerWords(error.message) : "JustCall couldn't be reached.";
}

/** The client's rate-limit messages talk about "the export"; here it is adding to the Sales Dialer. */
function dialerWords(message: string): string {
  return message
    .replace("so the export stopped", "so adding to the Sales Dialer stopped")
    .replace("export the rest again", "add the rest again")
    .replace("Export the rest after that", "Add the rest after that");
}

function agentEmails(campaign: DialerCampaign): string[] {
  return campaign.agents.map((a) => a.email);
}

// --- The picker ----------------------------------------------------------------------------

/**
 * The Sales Dialer campaigns this person may add leads to (done rule 2): an
 * admin every active campaign, a rep the active ones JustCall assigns to
 * their email. Each says who JustCall assigns it to.
 */
export async function getDialerCampaignChoices(deps: Deps = {}): Promise<DialerCampaignChoices> {
  const user = await requireUser();
  const forAdmin = user.role === "admin";
  const client = deps.client === undefined ? justCallClientFromEnv() : deps.client;
  if (!client) return { campaigns: [], error: NOT_CONFIGURED_MESSAGE, forAdmin };
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new JustCallApiError("timeout", `JustCall didn't answer within ${LIST_WAIT_MS / 1000} seconds. Try again.`)),
      LIST_WAIT_MS,
    );
  });
  let campaigns: DialerCampaign[];
  try {
    campaigns = await Promise.race([activeCampaigns(client, now), tooSlow]);
  } catch (error) {
    return { campaigns: [], error: messageOf(error), forAdmin };
  } finally {
    clearTimeout(timer);
  }
  return {
    campaigns: campaigns
      .filter((c) => canUseDialerCampaign(user, { status: c.status, agentEmails: agentEmails(c) }))
      .map((c) => ({ id: c.id, name: c.name, agentNames: c.agents.map((a) => a.name ?? a.email) }))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" })),
    error: null,
    forAdmin,
  };
}

// --- Add to Sales Dialer ----------------------------------------------------------------------

/** The lead as Sales Dialer gets it. */
export interface DialerContactSource {
  organizationName: string;
  personName: string | null;
  workingEmail: string | null;
  emailAllowed: "yes" | "no" | "unknown";
}

/**
 * Exactly what the CRM sends with the number (Sales Dialer's contact has a
 * `name` and an `email`, no company): the name is the CRM's "Person name"
 * with the organization in brackets ("Maria Lopez (Acme Foundation)"), or
 * the organization's name alone; the email is the working email, unless
 * "Email allowed?" is No (as Export does). One line, at most 200 characters each.
 */
export function dialerContactFor(lead: DialerContactSource): { name: string; email: string } {
  const person = tidy(lead.personName);
  const organization = tidy(lead.organizationName);
  const name = person ? tidy(`${person} (${organization})`) : organization;
  return { name, email: lead.emailAllowed === "no" ? "" : tidy(lead.workingEmail) };
}

function tidy(text: string | null | undefined): string {
  const out = (text ?? "").replace(/\s+/g, " ").trim();
  return out.length > 200 ? out.slice(0, 200).trim() : out;
}

class TrashedError extends Error {}
/** Under the lock the lead had no JustCall contact (the export before it didn't stick). */
class NotExportedError extends Error {}

/**
 * Adds the selected leads to one Sales Dialer campaign (see the module
 * comment). At most SALES_DIALER_ADD_LIMIT per request; the result lists
 * every selected lead.
 */
export async function addLeadsToDialerCampaign(
  leadIds: string[],
  campaignId: string,
  options: { baseUrl?: string | null } = {},
  deps: Deps = {},
): Promise<DialerAddResult> {
  const user = await requireUser();
  const ids = selectedIds(leadIds);
  if (typeof campaignId !== "string" || !CAMPAIGN_ID.test(campaignId)) throw new InvalidInputError("Choose a campaign from the list.");
  const client = deps.client === undefined ? justCallClientFromEnv() : deps.client;
  if (!client) throw new NotConfiguredError(NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const started = now();
  const db = await getDb();

  // The campaign first, before anything about a lead is read or sent: it must
  // be active, and a rep's must be assigned to them in JustCall (done rule 2).
  let campaign: DialerCampaign | null = null;
  let stopped: string | null = null;
  try {
    campaign = await findActiveDialerCampaign(client, campaignId, now);
  } catch (error) {
    stopped = messageOf(error);
  }
  if (!stopped) {
    if (!campaign) throw new NotFoundError("That Sales Dialer campaign isn't active in JustCall any more. Choose another.");
    if (
      !canUseDialerCampaign(user, { status: campaign.status, agentEmails: agentEmails(campaign) }) &&
      !(isActiveDialerCampaign(campaign.status) && (await createdByThem(db, user, campaign.id)))
    ) {
      throw new ForbiddenError(
        user.role === "admin"
          ? "That Sales Dialer campaign isn't active in JustCall any more. Choose another."
          : "That Sales Dialer campaign isn't assigned to you in JustCall.",
      );
    }
  }

  const sorted = await sortSelection(db, user, ids);
  return runAdd({ db, user, client, ids, sorted, campaign, campaignId, stopped, started, now, baseUrl: options.baseUrl });
}

/**
 * Unit 3.24, "New campaign" (done rules docs/done/justcall-campaign-create.md
 * 1–3; docs/architecture.md "New Sales Dialer campaign (unit 3.24)"): creates
 * a Sales Dialer campaign called `name` in JustCall, records it
 * (`dialer_campaigns_created`, so the Sales Dialer page lists it at once),
 * then adds the selection to it exactly as `addLeadsToDialerCampaign` does
 * (the same skips, refusals under each lead's lock, and result).
 *
 * - Nothing is created when the request is invalid (no leads, over the
 *   limit, no name or too long a name, JustCall not set up), when none of
 *   the selection can be added (all do not call, paused, in Trash, without a
 *   phone or not the person's), when JustCall's campaigns can't be read, or
 *   when an active campaign already has this name (any case).
 * - Created, then the adds fail (a refused key, the rate limit, each lead
 *   refused): the campaign and its record stay, and the result says so.
 * - Every approved user may create one, for the leads they may see (as Add
 *   to Sales Dialer). JustCall decides who it is assigned to; the result
 *   names them.
 */
export async function createDialerCampaignAndAdd(
  leadIds: string[],
  name: string,
  options: { baseUrl?: string | null } = {},
  deps: Deps = {},
): Promise<DialerAddResult> {
  const user = await requireUser();
  const ids = selectedIds(leadIds);
  const campaignName = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
  if (!campaignName) throw new InvalidInputError("Type a name for the new campaign.");
  if (campaignName.length > NEW_DIALER_CAMPAIGN_NAME_MAX) {
    throw new InvalidInputError(`Campaign names can be up to ${NEW_DIALER_CAMPAIGN_NAME_MAX} characters.`);
  }
  const client = deps.client === undefined ? justCallClientFromEnv() : deps.client;
  if (!client) throw new NotConfiguredError(NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const started = now();
  const db = await getDb();
  const forAdmin = user.role === "admin";
  const creation: DialerCampaignCreation = { name: campaignName, created: false, agentNames: [], assignedToYou: false, recordError: null };

  const sorted = await sortSelection(db, user, ids);
  const notCreated = (why: string) =>
    runAdd({ db, user, client, ids, sorted, campaign: null, campaignId: "", stopped: why, started, now, baseUrl: options.baseUrl, creation, forAdmin });

  if (sorted.toSend.length === 0) {
    return notCreated(`No campaign was created: none of the selected leads can be added to the Sales Dialer.`);
  }

  // One campaign per name: a second press, or a retry after a timeout that did create it, finds it here.
  try {
    const key = campaignName.toLowerCase();
    const same = (await activeCampaigns(client, now, { fresh: true })).find((c) => c.name.toLowerCase() === key);
    if (same) {
      return notCreated(
        `No campaign was created: JustCall already has an active Sales Dialer campaign called “${same.name}”. Add to that campaign instead, or choose another name.`,
      );
    }
  } catch (error) {
    return notCreated(`No campaign was created: JustCall's campaigns couldn't be read to check the name. ${messageOf(error)}`);
  }

  let campaign: DialerCampaign;
  try {
    campaign = await client.createDialerCampaign(campaignName);
  } catch (error) {
    const unsure = error instanceof JustCallApiError && (error.kind === "timeout" || error.kind === "network" || error.kind === "server");
    return notCreated(
      `JustCall didn't create the campaign “${campaignName}”: ${creationWords(messageOf(error))}${
        unsure ? " It may have been created anyway: check JustCall's Sales Dialer before trying again." : ""
      }`,
    );
  }
  creation.created = true;
  creation.name = campaign.name;
  creation.agentNames = campaign.agents.map((a) => a.name ?? a.email);
  // Any of the person's sign-in emails (unit 3.31, user-emails.md rule 2).
  creation.assignedToYou = campaign.agents.some((a) => isOneOfTheirEmails(user, a.email));
  // The picker's list is a minute old at most; the new campaign should be in it next time.
  resetDialerCampaignCache();

  // Recorded before any lead is added, in its own commit: the Sales Dialer page lists it from now on,
  // and it stays recorded whatever happens to the adds.
  try {
    await db.transaction(async (tx) => {
      await tx
        .insert(dialerCampaignsCreated)
        .values({ campaignId: campaign.id, name: campaign.name, createdById: user.id })
        .onConflictDoNothing({ target: dialerCampaignsCreated.campaignId });
      // Unit 6.3 (done rule platform.md 7).
      await audit(tx, {
        actor: user,
        action: "dialer_campaign.created",
        target: { type: "dialer_campaign", id: String(campaign.id), label: campaign.name },
        after: { name: campaign.name, agents: creation.agentNames },
      });
    });
  } catch (error) {
    console.error("New Sales Dialer campaign: created in JustCall, but not recorded", error instanceof Error ? error.message : error);
    creation.recordError =
      "The CRM couldn't record the campaign itself, so the Sales Dialer page shows it only once a lead is in it.";
  }

  return runAdd({ db, user, client, ids, sorted, campaign, campaignId: campaign.id, stopped: null, started, now, baseUrl: options.baseUrl, creation, forAdmin });
}

/**
 * Unit 3.17: the person created this campaign with "New campaign" (3.24's
 * `dialer_campaigns_created`). A big selection goes to a new campaign in
 * batches: the first creates it, the rest are added to it here, and a rep may
 * finish adding their own selection to the campaign they created even when
 * JustCall assigned it to someone else (the first batch already could).
 */
async function createdByThem(db: Database, user: CurrentUser, campaignId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: dialerCampaignsCreated.id })
    .from(dialerCampaignsCreated)
    .where(and(eq(dialerCampaignsCreated.campaignId, campaignId), eq(dialerCampaignsCreated.createdById, user.id)))
    .limit(1);
  return Boolean(row);
}

/** The selection: 1 to SALES_DIALER_ADD_LIMIT ids, duplicates dropped. */
function selectedIds(leadIds: string[]): string[] {
  if (!Array.isArray(leadIds) || leadIds.length === 0) throw new InvalidInputError("Select at least one lead to add.");
  const ids = [...new Set(leadIds.filter((id) => typeof id === "string"))];
  if (ids.length > SALES_DIALER_ADD_LIMIT) {
    throw new InvalidInputError(
      `You selected ${ids.length} leads. One run adds up to ${SALES_DIALER_ADD_LIMIT} to the Sales Dialer; select fewer and add the rest after.`,
    );
  }
  return ids;
}

/** The client's rate-limit messages talk about adding; a creation that failed is about the campaign. */
function creationWords(message: string): string {
  return message
    .replace(/,? so adding to the Sales Dialer stopped\./, ".")
    .replace("then add the rest again", "then try again")
    .replace("Add the rest after that", "Try again after that");
}

type SkipFn = (
  leadId: string,
  organizationName: string | null,
  reason: DialerSkipReason,
  extra?: { message?: string | null; exported?: boolean },
) => void;

interface SortedSelection {
  /** The leads skipped before anything is sent, with their reasons. */
  skipped: DialerAddItem[];
  /** The leads to send, in the order selected. */
  toSend: { id: string; name: string; inJustCall: boolean }[];
}

/**
 * What the person may see of the selection, and why the CRM won't call any
 * of it (done rule 3: not theirs, Trash, do not call, paused, no phone).
 * Reads only; each lead is checked again under its lock before it is sent.
 */
async function sortSelection(db: Database, user: CurrentUser, ids: string[]): Promise<SortedSelection> {
  const valid = ids.filter(isUuid);
  const rows = valid.length
    ? await db
        .select({
          id: leads.id,
          organizationName: organizations.name,
          assignedRepId: leads.assignedRepId,
          phone: leads.phone,
          justcallContactId: leads.justcallContactId,
          deletedAt: leads.deletedAt,
          orgDeletedAt: organizations.deletedAt,
        })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(inArray(leads.id, valid))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const blocks = await outreachBlocks(db, ids);

  const skipped: DialerAddItem[] = [];
  const skip = (leadId: string, organizationName: string | null, reason: DialerSkipReason) =>
    skipped.push({ leadId, organizationName, outcome: "skipped", reason, message: null, exported: false });
  const toSend: SortedSelection["toSend"] = [];

  for (const id of ids) {
    const row = byId.get(id);
    if (!row || !canViewLead(user, row.assignedRepId)) {
      skip(id, null, "not_visible");
      continue;
    }
    if (row.deletedAt || row.orgDeletedAt) {
      skip(id, row.organizationName, "trashed");
      continue;
    }
    const block = blocks.get(id);
    if (block === "not_found") skip(id, null, "not_visible");
    else if (block === "do_not_call") skip(id, row.organizationName, "do_not_call");
    else if (block === "dnc_phone_review") skip(id, row.organizationName, "paused");
    else if (!row.phone) skip(id, row.organizationName, "no_phone");
    else toSend.push({ id, name: row.organizationName, inJustCall: Boolean(row.justcallContactId) });
  }
  return { skipped, toSend };
}

/**
 * Sends the sorted selection to the campaign, one lead at a time (rule 6 of
 * sales-dialer.md), and builds the result. With no campaign or `stopped`
 * already set, nothing is sent and every lead to send is "not sent".
 */
async function runAdd({
  db,
  user,
  client,
  ids,
  sorted,
  campaign,
  campaignId,
  stopped: stoppedAtStart,
  started,
  now,
  baseUrl: rawBaseUrl,
  creation,
  forAdmin,
}: {
  db: Database;
  user: CurrentUser;
  client: JustCallClient;
  ids: string[];
  sorted: SortedSelection;
  campaign: DialerCampaign | null;
  campaignId: string;
  stopped: string | null;
  started: number;
  now: () => number;
  baseUrl?: string | null;
  creation?: DialerCampaignCreation;
  forAdmin?: boolean;
}): Promise<DialerAddResult> {
  let stopped = stoppedAtStart;
  const baseUrl = rawBaseUrl?.trim() || null;
  const items = new Map<string, DialerAddItem>();
  for (const item of sorted.skipped) items.set(item.leadId, item);
  const skip: SkipFn = (leadId, organizationName, reason, { message = null, exported = false } = {}) =>
    items.set(leadId, { leadId, organizationName, outcome: "skipped", reason, message, exported });

  const latest = new Map<string, LeadSummary>();
  for (const { id, name, inJustCall } of sorted.toSend) {
    if (!stopped && now() - started > SALES_DIALER_TIME_BUDGET_MS) {
      stopped = `The run stopped after ${Math.round(SALES_DIALER_TIME_BUDGET_MS / 60_000)} minutes (JustCall's rate limit slows large runs). Select the leads not added and add them again.`;
    }
    if (stopped || !campaign) {
      // Unit 3.24: "New campaign" that wasn't created: `stopped` says why once; each lead just says so.
      skip(id, name, "not_sent", { message: creation && !creation.created ? "no campaign was created." : stopped });
      continue;
    }
    let exported = false;
    try {
      if (!inJustCall) {
        // Done rule 1: not in JustCall yet, so the export runs first, exactly as Export to JustCall.
        const sent = await exportOne(db, user, id, client, baseUrl);
        exported = true;
        if (sent.lead) latest.set(id, sent.lead);
      }
      const { lead, outcome } = await addOne(db, user, id, campaign, client);
      if (lead) latest.set(id, lead);
      items.set(id, { leadId: id, organizationName: lead?.organizationName ?? name, outcome, reason: null, message: null, exported });
    } catch (error) {
      if (error instanceof OutreachPausedError) skip(id, name, "paused", { exported });
      else if (error instanceof DoNotCallError) skip(id, name, "do_not_call", { exported });
      else if (error instanceof TrashedError) skip(id, name, "trashed", { exported });
      else if (error instanceof NotFoundError || error instanceof ForbiddenError) {
        // The export says "not found" for a lead moved to Trash a moment ago: say so, for a lead the person may see.
        if (await trashedAndVisible(db, user, id)) skip(id, name, "trashed", { exported });
        else skip(id, null, "not_visible", { exported });
      }
      else if (error instanceof NoPhoneError) skip(id, name, "no_phone", { exported });
      else if (error instanceof NotExportedError) {
        skip(id, name, "justcall_error", { message: "It isn't in JustCall: export it, then add it again.", exported });
      } else if (error instanceof JustCallApiError) {
        const said = messageOf(error);
        skip(id, name, "justcall_error", { message: exported || inJustCall ? said : `Not sent to JustCall first: ${said}`, exported });
        if (error.stopsBatch) stopped = said;
      } else {
        console.error("Add to Sales Dialer failed for a lead", error instanceof Error ? error.message : error);
        skip(id, name, "justcall_error", {
          message: "Something went wrong on the CRM's side; nothing more was saved for this lead.",
          exported,
        });
      }
    }
  }

  const list = ids.map((id) => items.get(id)!);
  const added = list.filter((i) => i.outcome === "added").length;
  const already = list.filter((i) => i.outcome === "already").length;
  // Unit 3.24: created, then nothing got in: say so plainly (the campaign and its record stay).
  if (creation?.created && added + already === 0 && stopped === null) {
    stopped = "The campaign was created in JustCall, but none of the selected leads could be added to it. The campaign stays in JustCall and on the Sales Dialer page.";
  } else if (creation?.created && added + already === 0 && stopped) {
    stopped = `The campaign was created in JustCall, but no lead was added: ${stopped} The campaign stays in JustCall and on the Sales Dialer page.`;
  }
  return {
    campaignId,
    campaignName: campaign?.name ?? null,
    items: list,
    added,
    already,
    skipped: list.filter((i) => i.outcome === "skipped").length,
    exported: list.filter((i) => i.exported).length,
    stopped,
    leads: [...latest.values()],
    ...(creation ? { creation, forAdmin: forAdmin ?? user.role === "admin" } : {}),
  };
}

/**
 * One lead, in its own transaction: lock the lead, check the person and the
 * outreach guard under the lock, ask JustCall which campaigns have the number,
 * add it unless the campaign already does, then record it
 * (`lead_dialer_campaigns` and the timeline). If JustCall fails, the
 * transaction rolls back and nothing is stored. Publishes `lead.changed`
 * after the commit.
 */
async function addOne(
  db: Database,
  user: CurrentUser,
  leadId: string,
  campaign: DialerCampaign,
  client: JustCallClient,
): Promise<{ lead: LeadSummary | null; outcome: "added" | "already" }> {
  // Wait out JustCall's per-minute limit before locking the lead (as the export does).
  await client.ready();
  const { applied, outcome } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        organizationName: organizations.name,
        personName: leads.personName,
        phone: leads.phone,
        workingEmail: leads.workingEmail,
        emailAllowed: leads.emailAllowed,
        assignedRepId: leads.assignedRepId,
        justcallContactId: leads.justcallContactId,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!row || !canViewLead(user, row.assignedRepId)) throw new NotFoundError();
    if (row.deletedAt || row.orgDeletedAt) throw new TrashedError();
    // The guard (done rules all-features 2 and 5, sales-dialer 3), under the lead's lock,
    // before JustCall is asked anything about this lead.
    await assertOutreachAllowed(tx, leadId);
    if (!row.phone) throw new NoPhoneError();
    if (!row.justcallContactId) throw new NotExportedError();

    const phone = `+1${row.phone}`;
    // The open row for this number (a lead whose phone was edited may also have an open row for
    // the number it had then: it stays, so leaving the campaign later takes out both numbers).
    const open = await openDialerRow(tx, leadId, campaign.id, phone);
    const already = (await client.dialerCampaignIdsWithNumber(phone)).includes(campaign.id);
    if (already && open) return { applied: null, outcome: "already" as const };
    const contactId = already ? null : (await client.addToDialerCampaign({ campaignId: campaign.id, phone, ...dialerContactFor(row) })).contactId;

    const at = new Date();
    if (open) {
      // The CRM had this number as in the campaign, but JustCall didn't any more (taken out there): added again.
      await tx
        .update(leadDialerCampaigns)
        .set({ campaignName: campaign.name, dialerContactId: contactId, addedById: user.id, addedAt: at, updatedAt: at })
        .where(eq(leadDialerCampaigns.id, open));
    } else {
      await tx.insert(leadDialerCampaigns).values({
        leadId,
        campaignId: campaign.id,
        campaignName: campaign.name,
        phone,
        dialerContactId: contactId,
        addedById: user.id,
        addedAt: at,
      });
    }
    // Done rule 1: "Added to Sales Dialer campaign <name> by <rep>" (the screen adds "by <rep>"
    // from the row's author). Nothing else about the lead changes: `set` is empty.
    const note = already
      ? `${dialerCampaignAddLine(campaign.name, true)}\nJustCall already had its number in this campaign; the CRM shows it from now on.`
      : dialerCampaignAddLine(campaign.name, false);
    const applied = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
      set: {},
      history: { kind: "dialer_campaign_added", fromStatus: lead.status, toStatus: lead.status, source: "manual", note },
    }));
    return { applied, outcome: already ? ("already" as const) : ("added" as const) };
  });
  if (!applied) return { lead: null, outcome };
  // Committed: it is in the campaign and the CRM has recorded it, whatever happens next.
  try {
    const written = await publishAppliedChange(db, user, leadId, applied);
    return { lead: written.lead, outcome };
  } catch (error) {
    console.error("Add to Sales Dialer: saved, but the change wasn't published", error instanceof Error ? error.message : error);
    return { lead: null, outcome };
  }
}

/** Whether the lead is in Trash (itself or its organization) and the person may see it otherwise. */
async function trashedAndVisible(db: Database, user: CurrentUser, leadId: string): Promise<boolean> {
  const [row] = await db
    .select({ assignedRepId: leads.assignedRepId, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .limit(1);
  return Boolean(row && canViewLead(user, row.assignedRepId) && (row.deletedAt || row.orgDeletedAt));
}

async function openDialerRow(tx: Tx, leadId: string, campaignId: string, phone: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: leadDialerCampaigns.id })
    .from(leadDialerCampaigns)
    .where(
      and(
        eq(leadDialerCampaigns.leadId, leadId),
        eq(leadDialerCampaigns.campaignId, campaignId),
        eq(leadDialerCampaigns.phone, phone),
        isNull(leadDialerCampaigns.removedAt),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}
