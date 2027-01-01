import { eq, inArray, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { importBatches, leadDialerCampaigns, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import {
  CAMPAIGN_IMPORT_ITEMS_SHOWN,
  CAMPAIGN_IMPORT_PAGES_PER_RUN,
  CAMPAIGN_IMPORT_TIME_BUDGET_MS,
  campaignImportedNote,
  type CampaignImportItem,
  type CampaignImportResult,
} from "@/lib/campaign-import";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { dialerCampaignAddLine } from "@/lib/sales-dialer";
import { requireAdmin, type CurrentUser } from "@/server/auth";
import { attachCallsMatchingLeads } from "./call-review";
import { audit } from "./audit";
import { InvalidInputError, NotConfiguredError, NotFoundError } from "./errors";
import { publishLeadsImported, publishNotificationsChanged } from "./events";
import { takeImportLock } from "./imports";
import {
  JustCallApiError,
  justCallClientFromEnv,
  NOT_CONFIGURED_MESSAGE,
  type DialerCampaign,
  type DialerCampaignContact,
  type JustCallClient,
} from "./justcall-api";
import { applyLeadChangeInTx, displayName, publishAppliedChange, type AppliedLeadChange, type Tx } from "./leads";
import { insertReviewItemsInTx, notifyLeadsAssignedInTx, personActor } from "./notifications";
import { assignNewLeadsByRulesInTx } from "./lead-rotation";
import { kickOutreachRemovals, queueDialerRemovalRequestInTx } from "./outreach-removal-queue";
import { sharedPhoneReview } from "./record-checks";
import { findActiveDialerCampaign } from "./sales-dialer";
import { findUserByAnyEmail } from "./users";
import { createPrimaryContactsInTx, phoneHolders } from "./contact-store";
import { webhookLeadsCreatedInTx } from "./webhooks";

/**
 * Campaign contacts into the CRM (unit 2.17; done rules
 * docs/done/campaign-import.md 1, 2, 4 and 5, all-features.md 2 and 5;
 * docs/architecture.md, "Campaign contacts into the CRM").
 *
 * The first live Sales Dialer run called numbers loaded into a campaign in
 * JustCall directly, which the CRM didn't hold, so every call landed on
 * Review as "matched no lead". On Settings → JustCall an admin picks one of
 * JustCall's active Sales Dialer campaigns (2.16's list: admins see all) and
 * imports it:
 *
 * - Reads every contact (`GET /v2.1/sales_dialer/campaigns/contacts`, 50 a
 *   page, oldest first), page by page, within the client's rate-limit waits
 *   and a two-minute budget like Export and Add to Sales Dialer. A campaign
 *   bigger than one run says where it stopped; "Continue the import" goes on
 *   from that page, and running it again from the start adds only what's new.
 * - Each page is written in its own transaction behind the CSV import's lock
 *   (`takeImportLock`), so a stopped run keeps what it wrote. Per contact, by
 *   its number (`normalizePhone`, the CSV import's and the webhook's rule):
 *   - none usable → skipped; on Sales Dialer's own do-not-call list → skipped;
 *   - a do-not-call lead has it (in Trash or not) → skipped, nothing created
 *     or recorded, and the 2.12 runner is asked to take the number out of the
 *     campaign (`queueDialerRemovalRequestInTx`: done rule 4, all-features 5);
 *     a lead whose outreach is paused has it → the same;
 *   - leads outside Trash have it → "already here": nothing about them
 *     changes; each is recorded as in the campaign (a `lead_dialer_campaigns`
 *     row as 2.16 records adds, and a "Found in Sales Dialer campaign" row
 *     through `applyLeadChangeInTx`), unless it already is;
 *   - else a new organization and lead: organization = the contact's company,
 *     else its name, else its number; person name, phone, email; status New;
 *     assigned to the campaign's one JustCall agent when that agent's email is
 *     an approved CRM user's, else (unit 3.3) the next reps in the lead rotation (`assignNewLeadsByRulesInTx`); the timeline row "Imported from
 *     Sales Dialer campaign “X” by <admin>"; a `lead_dialer_campaigns` row, so
 *     2.12's removal applies; an import batch, so "View imported" lists them.
 *     A second contact with the same number makes no second lead: it is
 *     "already here", and the lead gets the CSV import's `duplicate_phone`
 *     item naming the other contacts (`sharedPhoneReview`).
 * - Then the backlog (rule 2): open "matched no lead" Review items whose
 *   number now matches exactly one lead are attached to it and resolved
 *   (`attachCallsMatchingLeads`). Calls to numbers still unknown stay on
 *   Review, and nothing is ever created from a call by itself (rule 5).
 *
 * New leads are inserted like the CSV import's (they have no row to lock
 * yet); every change to an existing lead goes through `applyLeadChangeInTx`.
 * Nothing here calls, texts or emails anyone, and nothing is sent to
 * JustCall except reads (the removals are the runner's, after the response).
 */

const CAMPAIGN_ID = /^\d{1,15}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Deps {
  /** For tests: the JustCall client to use instead of one built from the environment. */
  client?: JustCallClient | null;
  /** For tests: milliseconds since the epoch. */
  now?: () => number;
}

/** The client's rate-limit messages talk about "the export"; here it is the import. */
function importWords(message: string): string {
  return message
    .replace("so the export stopped", "so the import stopped")
    .replace("export the rest again", "press Continue the import")
    .replace("Export the rest after that", "Continue the import after that");
}

function tidy(text: string | null | undefined, max = 200): string {
  const out = (text ?? "").replace(/\s+/g, " ").trim();
  return out.length > max ? out.slice(0, max).trim() : out;
}

/** Who the new leads go to (done rule 1). */
interface Assignee {
  repId: string | null;
  repName: string | null;
  note: string;
}

/**
 * The campaign's JustCall agent when there is exactly one and their email is
 * one of an approved CRM user's sign-in emails (ignoring case and spaces, as
 * 2.16 matches them; any of the person's emails since unit 3.31);
 * otherwise nobody, with why.
 */
async function campaignAssignee(db: Database, campaign: DialerCampaign): Promise<Assignee> {
  if (campaign.agents.length !== 1) {
    return {
      repId: null,
      repName: null,
      note: campaign.agents.length
        ? `New leads go to the reps in the lead rotation, in turn: JustCall assigns this campaign to ${campaign.agents.length} agents.`
        : "New leads go to the reps in the lead rotation, in turn: JustCall assigns this campaign to no agent.",
    };
  }
  const [agent] = campaign.agents;
  // Any of the person's sign-in emails (unit 3.31, user-emails.md rule 2); trimmed, any case.
  const found = await findUserByAnyEmail(db, agent.email);
  const user = found && found.status === "approved" ? found : null;
  if (!user) {
    return {
      repId: null,
      repName: null,
      note: `New leads go to the reps in the lead rotation, in turn: the campaign's JustCall agent, ${agent.email}, isn't an approved CRM user.`,
    };
  }
  const name = displayName(user) ?? user.email;
  return { repId: user.id, repName: name, note: `New leads go to ${name}, the campaign's JustCall agent.` };
}

/** What one run carries from page to page. */
interface RunState {
  admin: CurrentUser;
  adminName: string;
  campaign: DialerCampaign;
  assignee: Assignee;
  batchId: string | null;
  /** Contacts read on the pages before the one being written (the batch's first row count). */
  readBefore: number;
  /** Numbers this run made a lead for → that lead (a second contact with the number makes none). */
  createdThisRun: Map<string, { leadId: string; organizationId: string; name: string; duplicateItemId: string | null; others: string[] }>;
  /** Numbers whose removal from the campaign this run asked for already. */
  removalRequested: Set<string>;
  created: number;
  already: number;
  skipped: number;
  items: CampaignImportItem[];
  shown: { created: number; already: number; skipped: number };
}

function push(state: RunState, item: CampaignImportItem) {
  state[item.outcome]++;
  if (state.shown[item.outcome] < CAMPAIGN_IMPORT_ITEMS_SHOWN) {
    state.shown[item.outcome]++;
    state.items.push(item);
  }
}

/** A lead that has the number already, as the page reads it. */
interface Holder {
  leadId: string;
  organizationId: string;
  phone: string;
  organizationName: string;
  doNotCall: boolean;
  inTrash: boolean;
  paused: boolean;
}

/** What a page wrote, to publish after its commit. */
interface PageWork {
  applied: { leadId: string; outcome: AppliedLeadChange }[];
  createdAny: boolean;
  removals: number;
  notified: string[];
}

/**
 * Imports one Sales Dialer campaign's contacts as leads (see the module
 * comment). Admins only. `startPage` continues a run that stopped (0, the
 * default, reads the campaign from the start).
 */
export async function importDialerCampaign(
  campaignId: string,
  options: { startPage?: number } = {},
  deps: Deps = {},
): Promise<CampaignImportResult> {
  const admin = await requireAdmin();
  if (typeof campaignId !== "string" || !CAMPAIGN_ID.test(campaignId)) throw new InvalidInputError("Choose a campaign from the list.");
  const startPage =
    typeof options.startPage === "number" && Number.isSafeInteger(options.startPage) && options.startPage >= 0 && options.startPage < 100_000
      ? options.startPage
      : 0;
  const client = deps.client === undefined ? justCallClientFromEnv() : deps.client;
  if (!client) throw new NotConfiguredError(NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const started = now();
  const db = await getDb();

  let campaign: DialerCampaign | null;
  try {
    campaign = await findActiveDialerCampaign(client, campaignId, now);
  } catch (error) {
    if (error instanceof JustCallApiError) throw new JustCallApiError(error.kind, importWords(error.message), error.status);
    throw error;
  }
  if (!campaign) throw new NotFoundError("That Sales Dialer campaign isn't active in JustCall any more. Choose another.");

  const state: RunState = {
    admin,
    adminName: displayName(admin) ?? admin.email,
    campaign,
    assignee: await campaignAssignee(db, campaign),
    batchId: null,
    readBefore: 0,
    createdThisRun: new Map(),
    removalRequested: new Set(),
    created: 0,
    already: 0,
    skipped: 0,
    items: [],
    shown: { created: 0, already: 0, skipped: 0 },
  };

  let read = 0;
  let page = startPage;
  let stopped: string | null = null;
  let nextPage: number | null = null;
  let removals = 0;
  for (;;) {
    if (page - startPage >= CAMPAIGN_IMPORT_PAGES_PER_RUN) {
      stopped = `One run reads up to ${CAMPAIGN_IMPORT_PAGES_PER_RUN * 50} contacts, so it stopped there. Press Continue the import for the rest.`;
      nextPage = page;
      break;
    }
    if (page > startPage && now() - started > CAMPAIGN_IMPORT_TIME_BUDGET_MS) {
      stopped = `The import stopped after ${Math.round(CAMPAIGN_IMPORT_TIME_BUDGET_MS / 60_000)} minutes (JustCall's rate limit slows large campaigns). Press Continue the import for the rest; running it again from the start adds only what's new.`;
      nextPage = page;
      break;
    }
    let contacts: DialerCampaignContact[];
    let more: boolean;
    try {
      ({ contacts, more } = await client.listDialerCampaignContacts(campaign.id, page));
    } catch (error) {
      stopped =
        error instanceof JustCallApiError
          ? `${importWords(error.message)} Nothing was lost: what was read before is saved.`
          : "JustCall couldn't be reached, so the import stopped. What was read before is saved; press Continue the import to go on.";
      if (!(error instanceof JustCallApiError)) console.error("Campaign import: reading a page failed", error instanceof Error ? error.message : error);
      nextPage = page;
      break;
    }
    let work: PageWork;
    // What the page adds to the result; put back if its transaction rolls back, so the panel
    // counts only what was saved.
    const before = {
      batchId: state.batchId,
      created: state.created,
      already: state.already,
      skipped: state.skipped,
      items: state.items.length,
      shown: { ...state.shown },
    };
    state.readBefore = read;
    try {
      work = await db.transaction((tx) => writePage(tx, state, contacts));
    } catch (error) {
      Object.assign(state, { ...before, items: state.items.slice(0, before.items) });
      console.error("Campaign import: writing a page failed", error instanceof Error ? error.message : error);
      stopped = "Something went wrong on the CRM's side, so the import stopped; nothing from the last page read was saved. Press Continue the import to try it again.";
      nextPage = page;
      break;
    }
    read += contacts.length;
    removals += work.removals;
    await publishPage(db, admin, state, work);
    if (!more || !contacts.length) break;
    page++;
  }
  if (removals) kickOutreachRemovals();

  // Done rule 2: the calls already on Review whose number now matches a lead.
  const sweep = await attachCallsMatchingLeads(db, admin, {
    via: "campaign_import",
    attachedBy: `the import of Sales Dialer campaign “${campaign.name}” by ${state.adminName}`,
    after: `${state.adminName} imported Sales Dialer campaign “${campaign.name}”`,
  });

  return {
    campaignId: campaign.id,
    campaignName: campaign.name,
    assignedToName: state.assignee.repName,
    assignNote: state.assignee.note,
    startPage,
    read,
    created: state.created,
    already: state.already,
    skipped: state.skipped,
    items: state.items,
    stopped,
    nextPage,
    batchId: state.batchId,
    callsAttached: sweep.attached,
    callsMore: sweep.more,
  };
}

/** After a page's commit: open screens learn of it. Saved either way; a failed publish is only logged. */
async function publishPage(db: Database, admin: CurrentUser, state: RunState, work: PageWork): Promise<void> {
  if (work.createdAny && state.batchId) publishLeadsImported({ batchId: state.batchId, reassigned: [] });
  if (work.notified.length) publishNotificationsChanged(work.notified);
  for (const { leadId, outcome } of work.applied) {
    try {
      await publishAppliedChange(db, admin, leadId, outcome);
    } catch (error) {
      console.error(`Campaign import: lead ${leadId} was recorded but couldn't be published live.`, error instanceof Error ? error.message : error);
    }
  }
}

/** One page of contacts, in the caller's transaction (see the module comment). */
async function writePage(tx: Tx, state: RunState, contacts: DialerCampaignContact[]): Promise<PageWork> {
  await takeImportLock(tx);
  const { campaign, admin } = state;
  const work: PageWork = { applied: [], createdAny: false, removals: 0, notified: [] };
  const entries = contacts.map((contact) => ({ contact, phone: normalizePhone(contact.phone) }));
  const phones = [...new Set(entries.map((e) => e.phone).filter((p): p is string => Boolean(p)))];

  // Every lead with these numbers, Trash included (a do-not-call lead in Trash still counts).
  const holders = new Map<string, Holder[]>();
  // Unit 3.10 (several-contacts.md 5 and 6): any contact's number counts, not only the working phone.
  const pairs = phones.length ? await phoneHolders(tx, phones) : [];
  const holderIds = [...new Set(pairs.map((p) => p.leadId))];
  if (holderIds.length) {
    const rows = await tx
      .select({
        leadId: leads.id,
        organizationId: leads.organizationId,
        organizationName: organizations.name,
        doNotCall: leads.doNotCall,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
        paused: sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id}
          and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(inArray(leads.id, holderIds))
      .orderBy(leads.createdAt, leads.id);
    for (const r of rows) {
      for (const pair of pairs) {
        if (pair.leadId !== r.leadId) continue;
        const list = holders.get(pair.phone) ?? [];
        list.push({
          leadId: r.leadId,
          organizationId: r.organizationId,
          phone: pair.phone,
          organizationName: r.organizationName,
          doNotCall: r.doNotCall,
          inTrash: Boolean(r.deletedAt || r.orgDeletedAt),
          paused: Boolean(r.paused),
        });
        holders.set(pair.phone, list);
      }
    }
  }

  const newAssignments: { leadId: string; repId: string | null }[] = [];
  const duplicatesTouched = new Set<string>();
  for (const { contact, phone } of entries) {
    const company = tidy(contact.company);
    const person = tidy(contact.name);
    const name = company || person || (phone ? formatPhone(phone) : tidy(contact.phone)) || "A contact with no name";
    const shownPhone = phone ?? (tidy(contact.phone) || null);
    if (!phone) {
      push(state, { name, phone: shownPhone, outcome: "skipped", reason: "no_phone", note: null, leadId: null, organizationId: null });
      continue;
    }
    if ((contact.status ?? "").trim().toUpperCase() === "DNCA") {
      push(state, { name, phone, outcome: "skipped", reason: "dialer_dnc", note: null, leadId: null, organizationId: null });
      continue;
    }
    const all = holders.get(phone) ?? [];
    const request = { campaignId: campaign.id, campaignName: campaign.name, phone: `+1${phone}`, dialerContactId: contact.id };

    // Done rule 4: a do-not-call lead's number makes no lead and isn't recorded; it leaves the campaign.
    const dnc = all.filter((h) => h.doNotCall).sort((a, b) => Number(a.inTrash) - Number(b.inTrash));
    const live = all.filter((h) => !h.inTrash);
    const paused = live.filter((h) => h.paused);
    const blocked = dnc[0] ?? paused[0] ?? null;
    if (blocked) {
      const reason = dnc.length ? "do_not_call" : "paused";
      if (!state.removalRequested.has(phone)) {
        state.removalRequested.add(phone);
        const queued = await queueDialerRemovalRequestInTx(tx, blocked.leadId, reason, request, admin.id);
        if (queued !== "running") work.removals++;
      }
      push(state, { name, phone, outcome: "skipped", reason, note: null, leadId: null, organizationId: null });
      continue;
    }

    const madeNow = state.createdThisRun.get(phone);
    if (madeNow) {
      // A second contact with a number this run made a lead for: no second lead.
      const same = name.toLowerCase() === madeNow.name.toLowerCase();
      if (!same && !madeNow.others.some((o) => o.toLowerCase() === name.toLowerCase())) {
        madeNow.others.push(name);
        duplicatesTouched.add(phone);
      }
      push(state, {
        name,
        phone,
        outcome: "already",
        reason: null,
        note: `Same number as “${madeNow.name}”, made from an earlier contact of this campaign${same ? "" : "; see Review"}`,
        leadId: madeNow.leadId,
        organizationId: madeNow.organizationId,
      });
      continue;
    }

    if (live.length) {
      // Already here: nothing about the leads changes; each is recorded as in the campaign.
      let recorded = 0;
      for (const holder of live) {
        const [row] = await tx
          .insert(leadDialerCampaigns)
          .values({
            leadId: holder.leadId,
            campaignId: campaign.id,
            campaignName: campaign.name,
            phone: `+1${phone}`,
            dialerContactId: contact.id,
            addedById: admin.id,
            addedAt: new Date(),
          })
          .onConflictDoNothing()
          .returning({ id: leadDialerCampaigns.id });
        if (!row) continue;
        recorded++;
        const outcome = await applyLeadChangeInTx(tx, admin, holder.leadId, (lead) => ({
          set: {},
          history: {
            kind: "dialer_campaign_added",
            fromStatus: lead.status,
            toStatus: lead.status,
            source: "import",
            note: `${dialerCampaignAddLine(campaign.name, true)}\nThe import of the campaign by ${state.adminName} recorded it; nothing else about the lead changed.`,
          },
        }));
        work.applied.push({ leadId: holder.leadId, outcome });
      }
      const first = live[0];
      const others = live.length > 1 ? ` and ${live.length - 1} more` : "";
      push(state, {
        name,
        phone,
        outcome: "already",
        reason: null,
        note: recorded
          ? `Already in the CRM as “${first.organizationName}”${others}; now shown in this campaign`
          : `Already in the CRM as “${first.organizationName}”${others}, and already shown in this campaign`,
        leadId: first.leadId,
        organizationId: first.organizationId,
      });
      continue;
    }

    // A number the CRM doesn't have (or only on a lead in Trash): a new organization and lead.
    if (!state.batchId) {
      const [batch] = await tx
        .insert(importBatches)
        .values({ fileName: `Sales Dialer campaign “${campaign.name}”`, uploadedById: admin.id, rowCount: state.readBefore })
        .returning({ id: importBatches.id });
      state.batchId = batch.id;
    }
    const repId = state.assignee.repId;
    const email = tidy(contact.email).toLowerCase();
    const [org] = await tx
      .insert(organizations)
      .values({ name, assignedRepId: repId, importBatchId: state.batchId })
      .returning({ id: organizations.id });
    const [lead] = await insertLeads(tx, {
      organizationId: org.id,
      personName: person || null,
      phone,
      workingEmail: email && email.length <= 200 && EMAIL.test(email) ? email : null,
      status: "new",
      assignedRepId: repId,
      // Unit 4.3b (done rule lead-source.md 1): from this campaign, imported by this admin.
      ...leadSourceColumns("campaign_import", campaign.name, admin.id),
    }).returning({ id: leads.id });
    // Unit 3.10 (done rule several-contacts.md 5): the lead's one contact, the primary.
    await createPrimaryContactsInTx(tx, [lead.id], admin.id);
    await tx.insert(leadStatusHistory).values({
      leadId: lead.id,
      kind: "status_change",
      fromStatus: null,
      toStatus: "new",
      source: "import",
      changedById: admin.id,
      note: campaignImportedNote(campaign.name, state.adminName),
    });
    await tx.insert(leadDialerCampaigns).values({
      leadId: lead.id,
      campaignId: campaign.id,
      campaignName: campaign.name,
      phone: `+1${phone}`,
      dialerContactId: contact.id,
      addedById: admin.id,
      addedAt: new Date(),
    });
    // Unit 6.3 (done rule platform.md 7): the organization and lead this campaign's contact added.
    await audit(tx, [
      {
        actor: admin,
        action: "organization.created",
        target: { type: "organization", id: org.id, label: name },
        after: { name, assignedRepId: repId },
        details: { importBatchId: state.batchId, campaignId: campaign.id, campaignName: campaign.name },
        requestId: state.batchId,
      },
      {
        actor: admin,
        action: "lead.created",
        target: { type: "lead", id: lead.id, label: name },
        after: { personName: person || null, phone, status: "new", assignedRepId: repId, source: "campaign_import", sourceDetail: campaign.name },
        details: { organizationId: org.id, campaignId: campaign.id },
        requestId: state.batchId,
      },
    ]);
    newAssignments.push({ leadId: lead.id, repId });
    holders.set(phone, [
      { leadId: lead.id, organizationId: org.id, phone, organizationName: name, doNotCall: false, inTrash: false, paused: false },
    ]);
    state.createdThisRun.set(phone, { leadId: lead.id, organizationId: org.id, name, duplicateItemId: null, others: [] });
    work.createdAny = true;
    push(state, { name, phone, outcome: "created", reason: null, note: null, leadId: lead.id, organizationId: org.id });
  }

  // The CSV import's item for a number two contacts share (`duplicate_phone` on the lead made).
  let reviewsAdded = 0;
  for (const phone of duplicatesTouched) {
    const made = state.createdThisRun.get(phone)!;
    const plan = sharedPhoneReview(phone, made.others.map((n) => ({ name: n, doNotCall: false })), { selfDoNotCall: false });
    if (!plan) continue;
    const details = {
      ...plan.details,
      fileName: `Sales Dialer campaign “${campaign.name}”`,
      batchId: state.batchId,
      campaignId: campaign.id,
      source: "campaign_import",
      note: `Other contacts of the campaign have this number too; only one lead was made.`,
    };
    if (made.duplicateItemId) {
      await tx.update(reviewItems).set({ details, updatedAt: new Date() }).where(eq(reviewItems.id, made.duplicateItemId));
    } else {
      const { ids, notified } = await insertReviewItemsInTx(
        tx,
        [{ organizationId: made.organizationId, leadId: made.leadId, reason: plan.reason, details }],
        personActor(admin.id),
      );
      made.duplicateItemId = ids[0] ?? null;
      work.notified.push(...notified);
      reviewsAdded++;
    }
  }

  // Unit 6.3: one row per page of the campaign read, with what it did.
  await audit(tx, {
    actor: admin,
    action: "import.dialer_campaign",
    target: { type: "dialer_campaign", id: String(campaign.id), label: campaign.name },
    details: { contacts: contacts.length, created: newAssignments.length, reviewItemsAdded: reviewsAdded, importBatchId: state.batchId },
    requestId: state.batchId,
  });
  // The batch counts every contact this run read (it starts with the pages before it was made).
  if (state.batchId) {
    await tx
      .update(importBatches)
      .set({
        rowCount: sql`${importBatches.rowCount} + ${contacts.length}`,
        importedCount: sql`${importBatches.importedCount} + ${newAssignments.length}`,
        reviewCount: sql`${importBatches.reviewCount} + ${reviewsAdded}`,
      })
      .where(eq(importBatches.id, state.batchId));
  }
  // Unit 3.2a (notifications.md 1(a)): the campaign's agent is told of each lead given to them by the admin.
  work.notified.push(...(await notifyLeadsAssignedInTx(tx, newAssignments, admin.id)));
  // Unit 3.3 (done rule lead-assignment.md 1): with no agent to give them to, the page's new leads get
  // the next reps in the rotation, last, so the page's Review items are in place. The
  // `leads.imported` refresh shows them with their rep; the reps given one are notified.
  const unassigned = newAssignments.filter((a) => a.repId === null).map((a) => a.leadId);
  const byRules = await assignNewLeadsByRulesInTx(tx, unassigned, admin);
  work.notified.push(...byRules.notified);
  // Unit 6.2 (done rule platform.md 6): the page's new leads, with the rep they ended up with.
  await webhookLeadsCreatedInTx(
    tx,
    newAssignments.map((a) => a.leadId),
  );
  return work;
}
