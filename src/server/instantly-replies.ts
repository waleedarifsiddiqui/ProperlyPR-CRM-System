import { and, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  instantlyCampaignReps,
  instantlyWebhookEvents,
  leadCampaigns,
  leadEmailMessages,
  leads,
  organizations,
  users,
  type LeadEmailMessage,
} from "@/db/schema";
import { RefreshLimiter, refreshRefusalMessage, refreshRefusalReason, waitSeconds } from "@/lib/conversation-cooldown";
import { checkDraft } from "@/lib/email";
import {
  CONVERSATION_LIMIT,
  htmlToText,
  instantlyReplyNote,
  MESSAGE_TEXT_MAX,
  replyHtml,
  replySubject,
  splitReply,
  type ConversationMessage,
  type ConversationMessageKind,
  type InstantlyReplyInfo,
  type InstantlyReplySentView,
  type LeadConversation,
} from "@/lib/instantly-replies";
import { isUuid } from "@/lib/lead-query";
import { requireUser, type CurrentUser } from "./auth";
import {
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotConfiguredError,
  NotFoundError,
  RateLimitedError,
} from "./errors";
import { publishConversationChanged } from "./events";
import { INSTANTLY_NOT_CONFIGURED_MESSAGE, InstantlyApiError, type InstantlyClient, type InstantlyEmail } from "./instantly-api";
import { currentInstantlyClient } from "./instantly-settings";
import { canEditLead, canViewLead } from "./lead-access";
import { canReadLead } from "./comment-reads";
import { displayName } from "./lead-summary";
import { applyLeadChangeInTx, publishAppliedChange, type Tx } from "./leads";
import { assertAddressNotUnsubscribed, assertEmailAllowed, emailKey, unsubscribedAddresses } from "./outreach";

/**
 * Replies from Instantly campaigns (unit 2.9; done rules docs/done/instantly.md
 * 1–8, all-features.md 2 and 5, email.md 2; docs/architecture.md, "Replies
 * from Instantly").
 *
 * Reading (`storeInstantlyThread`): when a reply arrives, unit 2.7's webhook
 * hands over the lead address, the campaign and the leads it matched; after
 * the webhook has answered, the conversation is read from Instantly
 * (`GET /emails?lead=…&campaign_id=…`, outside any transaction) and stored in
 * `lead_email_messages`, once per lead and Instantly email id. If Instantly
 * can't be read, or doesn't list the reply yet, the reply's text from the
 * delivery stands in for it until Instantly's copy is read. The result goes
 * on the delivery's log row (`threadFetch`); nothing is thrown. "Check
 * Instantly" on the record does the same read for one lead, for every
 * campaign (`refreshLeadConversation`). Open records hear about it through
 * `conversation.changed`.
 *
 * Showing (`getLeadConversation`): a lead's messages for someone who may see
 * the lead; a rep sees only the messages of campaigns assigned to them (unit
 * 2.8's rule), an admin all.
 *
 * Answering (`sendInstantlyReply`): a reply to a received email goes out
 * through Instantly's reply API, from the campaign mailbox that received it,
 * to the address it came from. In one transaction with the lead row locked
 * `FOR UPDATE`: the person may change the lead (`canEditLead`) and use the
 * campaign; `assertEmailAllowed` (do not call, paused, Trash, do not email,
 * Email allowed = No); the address is still the lead's and hasn't
 * unsubscribed (`assertAddressNotUnsubscribed`); a request key not used
 * before (a retried request sends nothing twice). Then the timeline row,
 * Instantly's `POST /emails/reply`, and the message row; `lead.changed`
 * after the commit. No status, rep, do-not-call or do-not-email change.
 */

type Reader = Database | Tx;

export interface RepliesLog {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

/** Full bodies fetched one by one, at most, when the list cut them short. */
const FULL_BODY_FETCHES = 5;
const HTML_KEEP = 200_000;
/** How long "Check Instantly" waits before saying Instantly is slow. */
const REFRESH_WAIT_MS = 25_000;
/** A reply from the CRM whose Instantly id couldn't be read is matched to Instantly's copy within this window. */
const CLAIM_WINDOW_MS = 15 * 60_000;

// --- Reading conversations from Instantly ---------------------------------------------------

/** A reply as a webhook delivery carried it: what stands in while Instantly's copy can't be read. */
export interface WebhookReply {
  /** The delivery's `email_id`, if it looked like one. */
  emailId: string | null;
  /** The delivery's `email_account`. */
  mailbox: string | null;
  subject: string | null;
  text: string | null;
  html: string | null;
  autoReply: boolean;
  at: Date;
}

export interface ThreadRequest {
  /** The leads to store it for (outside Trash). */
  leadIds: string[];
  /** The lead's address in Instantly, lower case. */
  address: string;
  /** Only this campaign's emails, or every campaign's (null). */
  campaignId: string | null;
  campaignName: string | null;
  /** The webhook delivery's log row, when a delivery asked. */
  webhookEventId: string | null;
  /** The reply from the delivery, stored if Instantly can't give its own copy. */
  fallback: WebhookReply | null;
  /**
   * Unit 2.12: store it for leads in Trash too. Before the CRM takes a lead
   * out of a campaign (src/server/outreach-removals.ts), its conversation is
   * read, whatever made it leave; a trashed lead that is restored keeps it.
   */
  includeTrash?: boolean;
}

export interface ThreadResult {
  /** `stored`: read and stored; `fallback`: Instantly failed, the delivery's text stored; `failed`: neither; `none`: nothing to store. */
  status: "stored" | "fallback" | "failed" | "none";
  /** Emails Instantly listed for the conversation. */
  messages: number;
  /** Rows new to the CRM. */
  added: number;
  /** The delivery's text stands in for a reply Instantly didn't list. */
  usedFallback: boolean;
  error?: string;
}

function errorText(error: unknown): string {
  return error instanceof InstantlyApiError ? error.message : error instanceof Error ? error.name : "unknown error";
}

const lower = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();

function addressesOf(list: string | null): string[] {
  return (list ?? "")
    .split(/[,;]/)
    .map((a) => /<([^>]+)>/.exec(a)?.[1] ?? a)
    .map(lower)
    .filter(Boolean);
}

/**
 * The emails that belong to the conversation with `address`: Instantly's own
 * filter is trusted no further than the address appearing on the email. A
 * campaign is required (the inbox's other mail isn't the CRM's business); an
 * email with none takes its thread's campaign. Scheduled emails (not sent
 * yet) are left out.
 */
export function conversationEmails(emails: InstantlyEmail[], address: string, campaignId: string | null): (InstantlyEmail & { campaignId: string })[] {
  const threadCampaign = new Map<string, string>();
  for (const e of emails) if (e.threadId && e.campaignId) threadCampaign.set(e.threadId, e.campaignId);
  const out: (InstantlyEmail & { campaignId: string })[] = [];
  const seen = new Set<string>();
  for (const e of emails) {
    if (e.ueType === 4 || seen.has(e.id)) continue;
    const mentions = lower(e.lead) === address || lower(e.fromEmail) === address || addressesOf(e.toEmails).includes(address);
    if (!mentions) continue;
    const campaign = e.campaignId ?? (e.threadId ? threadCampaign.get(e.threadId) : undefined) ?? null;
    if (!campaign || (campaignId && campaign !== campaignId)) continue;
    seen.add(e.id);
    out.push({ ...e, campaignId: campaign });
  }
  return out;
}

/** How long after a reply its webhook delivery may be stamped (the delivery's time stands in for the reply's). */
const DELIVERY_LAG_MS = 10 * 60_000;

function timeOf(e: InstantlyEmail): number {
  const at = e.at ? Date.parse(e.at) : NaN;
  return Number.isFinite(at) ? at : Date.now();
}

/** Per campaign, when the newest reply from the lead that Instantly listed was received. */
function newestReplies(emails: (InstantlyEmail & { campaignId: string })[], address: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of emails) {
    if (directionOf(e, address) !== "in") continue;
    out.set(e.campaignId, Math.max(out.get(e.campaignId) ?? -Infinity, timeOf(e)));
  }
  return out;
}

/**
 * Instantly lists the reply a delivery reported: the delivery's email id, or
 * a reply from the lead in that campaign received no earlier than the
 * delivery's time less its lag (an older reply is an earlier one).
 */
function listsDeliveredReply(
  emails: (InstantlyEmail & { campaignId: string })[],
  address: string,
  campaignId: string | null,
  reply: WebhookReply,
): boolean {
  if (reply.emailId && emails.some((e) => e.id === reply.emailId && directionOf(e, address) === "in")) return true;
  const since = reply.at.getTime() - DELIVERY_LAG_MS;
  return emails.some((e) => directionOf(e, address) === "in" && (!campaignId || e.campaignId === campaignId) && timeOf(e) >= since);
}

/** In (from the lead) or out (to the lead). */
function directionOf(e: InstantlyEmail, address: string): "in" | "out" {
  if (e.ueType === 2) return "in";
  if (e.ueType === 1 || e.ueType === 3) return "out";
  return lower(e.fromEmail) === address ? "in" : "out";
}

function clipText(text: string | null, max: number): string | null {
  if (text === null) return null;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function rowFor(e: InstantlyEmail & { campaignId: string }, leadId: string, address: string, campaignName: string | null, webhookEventId: string | null) {
  const html = e.html && e.html.length <= HTML_KEEP ? e.html : null;
  const text = e.text?.trim() ? e.text : e.html ? htmlToText(e.html) : "";
  return {
    leadId,
    campaignId: e.campaignId,
    campaignName,
    instantlyEmailId: e.id,
    threadId: e.threadId,
    mailbox: e.eaccount ? lower(e.eaccount) : null,
    direction: directionOf(e, address),
    ueType: e.ueType,
    isAutoReply: e.isAutoReply,
    step: e.step,
    fromEmail: e.fromEmail ? lower(e.fromEmail) : null,
    toEmail: e.toEmails,
    subject: clipText(e.subject, 1000),
    bodyText: clipText(text, 100_000),
    bodyHtml: html,
    messageAt: e.at ? new Date(e.at) : new Date(),
    source: "instantly" as const,
    webhookEventId,
  };
}

/** Campaign names the CRM already knows (assignments, adds, deliveries), by id. */
async function campaignNames(reader: Reader, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const fromEvents = await reader
    .select({ id: instantlyWebhookEvents.campaignId, name: instantlyWebhookEvents.campaignName })
    .from(instantlyWebhookEvents)
    .where(and(inArray(instantlyWebhookEvents.campaignId, ids), isNotNull(instantlyWebhookEvents.campaignName)))
    .orderBy(desc(instantlyWebhookEvents.createdAt))
    .limit(200);
  const fromAdds = await reader
    .select({ id: leadCampaigns.campaignId, name: leadCampaigns.campaignName })
    .from(leadCampaigns)
    .where(inArray(leadCampaigns.campaignId, ids));
  const fromReps = await reader
    .select({ id: instantlyCampaignReps.campaignId, name: instantlyCampaignReps.campaignName })
    .from(instantlyCampaignReps)
    .where(inArray(instantlyCampaignReps.campaignId, ids));
  // Most trusted last: an admin's assignment refreshes the name on every save.
  for (const row of [...[...fromEvents].reverse(), ...fromAdds, ...fromReps]) if (row.id && row.name) out.set(row.id, row.name);
  return out;
}

/**
 * Reads the conversation with `request.address` from Instantly and stores it
 * for each lead (see the module comment). Never throws; the result says what
 * happened. Publishes `conversation.changed` for each lead it stored for.
 */
export async function storeInstantlyThread(
  db: Database,
  client: InstantlyClient | null,
  request: ThreadRequest,
  { log = console }: { log?: RepliesLog } = {},
): Promise<ThreadResult> {
  const address = lower(request.address);
  if (!request.leadIds.length || !address) return { status: "none", messages: 0, added: 0, usedFallback: false };
  let emails: (InstantlyEmail & { campaignId: string })[] | null = null;
  let error: string | null = null;
  try {
    if (!client) throw new InstantlyApiError("not_configured", INSTANTLY_NOT_CONFIGURED_MESSAGE);
    emails = conversationEmails(await client.listEmails({ lead: address, campaignId: request.campaignId }), address, request.campaignId);
    // The list may give only part of a long body: the whole one for a few of them.
    for (const partial of emails.filter((e) => e.bodyPartial).slice(-FULL_BODY_FETCHES)) {
      try {
        const full = await client.getEmail(partial.id);
        if (full) Object.assign(partial, { text: full.text, html: full.html, bodyPartial: full.bodyPartial });
      } catch (fullError) {
        log.warn(`Instantly: an email's full text couldn't be read (${errorText(fullError)}); the part Instantly listed is kept.`);
      }
    }
  } catch (fetchError) {
    error = errorText(fetchError);
    emails = null;
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const live = await tx
        .select({ id: leads.id })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(
          request.includeTrash
            ? inArray(leads.id, request.leadIds)
            : and(inArray(leads.id, request.leadIds), isNull(leads.deletedAt), isNull(organizations.deletedAt)),
        );
      const leadIds = live.map((l) => l.id);
      if (!leadIds.length) return { added: 0, usedFallback: false, leadIds };
      let added = 0;
      if (emails && emails.length) {
        const names = await campaignNames(tx, [...new Set(emails.map((e) => e.campaignId))]);
        if (request.campaignId && request.campaignName) names.set(request.campaignId, request.campaignName);
        for (const leadId of leadIds) {
          const known = new Set(
            (
              await tx
                .select({ id: leadEmailMessages.instantlyEmailId })
                .from(leadEmailMessages)
                .where(and(eq(leadEmailMessages.leadId, leadId), isNotNull(leadEmailMessages.instantlyEmailId)))
            ).map((r) => r.id),
          );
          for (const e of emails) {
            const row = rowFor(e, leadId, address, names.get(e.campaignId) ?? null, request.webhookEventId);
            if (!known.has(e.id) && row.direction === "out" && e.ueType === 3 && (await claimCrmReply(tx, row))) continue;
            await tx
              .insert(leadEmailMessages)
              .values(row)
              .onConflictDoUpdate({
                target: [leadEmailMessages.leadId, leadEmailMessages.instantlyEmailId],
                targetWhere: sql`${leadEmailMessages.instantlyEmailId} is not null`,
                set: {
                  campaignId: row.campaignId,
                  campaignName: sql`coalesce(excluded.campaign_name, ${leadEmailMessages.campaignName})`,
                  threadId: row.threadId,
                  mailbox: sql`coalesce(excluded.mailbox, ${leadEmailMessages.mailbox})`,
                  direction: row.direction,
                  ueType: row.ueType,
                  isAutoReply: row.isAutoReply,
                  step: row.step,
                  fromEmail: sql`coalesce(excluded.from_email, ${leadEmailMessages.fromEmail})`,
                  toEmail: sql`coalesce(excluded.to_email, ${leadEmailMessages.toEmail})`,
                  subject: sql`coalesce(excluded.subject, ${leadEmailMessages.subject})`,
                  // A reply sent from the CRM keeps the words the person wrote.
                  bodyText: sql`case when ${leadEmailMessages.source} = 'crm' then ${leadEmailMessages.bodyText} else excluded.body_text end`,
                  bodyHtml: sql`case when ${leadEmailMessages.source} = 'crm' then ${leadEmailMessages.bodyHtml} else excluded.body_html end`,
                  messageAt: row.messageAt,
                  source: sql`case when ${leadEmailMessages.source} = 'crm' then 'crm' else 'instantly' end`,
                  updatedAt: new Date(),
                },
              });
            if (!known.has(e.id)) {
              known.add(e.id);
              added++;
            }
          }
          // Instantly's own copies are in: a stand-in from a delivery isn't needed for a reply Instantly
          // now lists (one no later than the campaign's newest listed reply, give or take the delivery's lag).
          for (const [campaignId, newest] of newestReplies(emails, address)) {
            await tx
              .delete(leadEmailMessages)
              .where(
                and(
                  eq(leadEmailMessages.leadId, leadId),
                  eq(leadEmailMessages.source, "webhook"),
                  eq(leadEmailMessages.campaignId, campaignId),
                  lte(leadEmailMessages.messageAt, new Date(newest + DELIVERY_LAG_MS)),
                ),
              );
          }
        }
      }
      // Instantly couldn't be read, or doesn't list a reply from the lead yet: the delivery's text stands in.
      const listsReply = Boolean(request.fallback && emails && listsDeliveredReply(emails, address, request.campaignId, request.fallback));
      let usedFallback = false;
      if (request.fallback && !listsReply) {
        for (const leadId of leadIds) {
          const stored = await insertWebhookReply(tx, leadId, address, request);
          if (stored) added++;
          usedFallback = true;
        }
      }
      return { added, usedFallback, leadIds };
    });
    for (const leadId of outcome.leadIds) {
      if (!outcome.added && !(emails && emails.length)) continue;
      try {
        await publishConversation(db, leadId);
      } catch (publishError) {
        log.error(`Instantly: lead ${leadId}'s conversation was stored but couldn't be published live.`, publishError);
      }
    }
    const status: ThreadResult["status"] = emails
      ? emails.length || outcome.usedFallback
        ? "stored"
        : "none"
      : outcome.usedFallback
        ? "fallback"
        : "failed";
    return { status, messages: emails?.length ?? 0, added: outcome.added, usedFallback: outcome.usedFallback, ...(error ? { error } : {}) };
  } catch (storeError) {
    log.error("Instantly: a conversation couldn't be stored.", storeError instanceof Error ? storeError.name : storeError);
    return { status: "failed", messages: emails?.length ?? 0, added: 0, usedFallback: false, error: error ?? "The CRM couldn't store it." };
  }
}

/**
 * Instantly's copy of a reply sent from the CRM whose own answer gave no
 * email id: the CRM's row takes Instantly's id (same lead, mailbox and
 * subject, sent within 15 minutes) instead of showing the reply twice.
 */
async function claimCrmReply(tx: Tx, row: ReturnType<typeof rowFor>): Promise<boolean> {
  if (!row.mailbox || row.subject === null) return false;
  const from = new Date(row.messageAt.getTime() - CLAIM_WINDOW_MS);
  const to = new Date(row.messageAt.getTime() + CLAIM_WINDOW_MS);
  const [claimed] = await tx
    .update(leadEmailMessages)
    .set({ instantlyEmailId: row.instantlyEmailId, threadId: row.threadId, ueType: row.ueType, updatedAt: new Date() })
    .where(
      sql`${leadEmailMessages.id} = (select ${leadEmailMessages.id} from ${leadEmailMessages} where ${leadEmailMessages.leadId} = ${row.leadId}
        and ${leadEmailMessages.source} = 'crm' and ${leadEmailMessages.instantlyEmailId} is null
        and lower(${leadEmailMessages.mailbox}) = ${row.mailbox} and ${leadEmailMessages.subject} = ${row.subject}
        and ${leadEmailMessages.messageAt} between ${from} and ${to}
        order by ${leadEmailMessages.messageAt} limit 1)`,
    )
    .returning({ id: leadEmailMessages.id });
  return Boolean(claimed);
}

/** The delivery's reply as a stand-in row for one lead; false when it is there already. */
async function insertWebhookReply(tx: Tx, leadId: string, address: string, request: ThreadRequest): Promise<boolean> {
  const reply = request.fallback!;
  const text = reply.text?.trim() ? reply.text : reply.html ? htmlToText(reply.html) : "";
  const inserted = await tx
    .insert(leadEmailMessages)
    .values({
      leadId,
      campaignId: request.campaignId,
      campaignName: request.campaignName,
      instantlyEmailId: reply.emailId,
      mailbox: reply.mailbox ? lower(reply.mailbox) : null,
      direction: "in",
      ueType: 2,
      isAutoReply: reply.autoReply,
      fromEmail: address,
      toEmail: reply.mailbox ? lower(reply.mailbox) : null,
      subject: clipText(reply.subject, 1000),
      bodyText: clipText(text, 100_000),
      bodyHtml: reply.html && reply.html.length <= HTML_KEEP ? reply.html : null,
      messageAt: reply.at,
      source: "webhook",
      webhookEventId: request.webhookEventId,
    })
    .onConflictDoNothing()
    .returning({ id: leadEmailMessages.id });
  return inserted.length > 0;
}

async function publishConversation(db: Database, leadId: string): Promise<void> {
  const [lead] = await db
    .select({ repId: leads.assignedRepId })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (lead) publishConversationChanged({ leadId, leadAssignedRepId: lead.repId });
}

/**
 * The webhook's follow-up after a reply (unit 2.7 hands it over; the route
 * runs it after the answer): store the conversation and record the result on
 * the delivery's log row. Never throws.
 */
export async function fetchThreadForDelivery(
  db: Database,
  client: InstantlyClient | null,
  request: ThreadRequest,
  { log = console }: { log?: RepliesLog } = {},
): Promise<ThreadResult> {
  let result: ThreadResult;
  try {
    result = await storeInstantlyThread(db, client, request, { log });
  } catch (error) {
    result = { status: "failed", messages: 0, added: 0, usedFallback: false, error: errorText(error) };
  }
  if (result.status === "failed" || result.status === "fallback") {
    log.warn(`Instantly: the conversation for a reply couldn't be read from Instantly (${result.error ?? "unknown"}).`);
  }
  if (request.webhookEventId) {
    try {
      await db
        .update(instantlyWebhookEvents)
        .set({ threadFetch: { ...result, at: new Date().toISOString() }, updatedAt: new Date() })
        .where(eq(instantlyWebhookEvents.id, request.webhookEventId));
    } catch (error) {
      log.error("Instantly: the conversation read's result couldn't be recorded.", error instanceof Error ? error.name : error);
    }
  }
  return result;
}

// --- Showing a lead's conversation ----------------------------------------------------------

/** The campaigns a person may see the conversations of: null for every one (admins). */
async function visibleCampaigns(reader: Reader, user: CurrentUser): Promise<Set<string> | null> {
  if (user.role === "admin") return null;
  const rows = await reader
    .select({ id: instantlyCampaignReps.campaignId })
    .from(instantlyCampaignReps)
    .where(eq(instantlyCampaignReps.userId, user.id));
  return new Set(rows.map((r) => r.id));
}

type LeadRow = {
  id: string;
  organizationName: string;
  personName: string | null;
  workingEmail: string | null;
  publishedEmail: string | null;
  assignedRepId: string | null;
  deletedAt: Date | null;
  orgDeletedAt: Date | null;
};

async function readLead(reader: Reader, leadId: string, lock: boolean): Promise<LeadRow | null> {
  const query = reader
    .select({
      id: leads.id,
      organizationName: organizations.name,
      personName: leads.personName,
      workingEmail: leads.workingEmail,
      publishedEmail: leads.publishedEmailCandidate,
      assignedRepId: leads.assignedRepId,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId));
  const [row] = lock ? await query.for("update", { of: leads }).limit(1) : await query.limit(1);
  return row ?? null;
}

/** Why nobody may email this lead now (the guard's own words), or null. */
async function emailBlock(reader: Reader, lead: LeadRow): Promise<string | null> {
  try {
    await assertEmailAllowed(reader, lead.id);
    const working = emailKey(lead.workingEmail);
    if (working) await assertAddressNotUnsubscribed(reader, working);
    return null;
  } catch (error) {
    if (error instanceof DoNotCallError || error instanceof DoNotEmailError) return error.message;
    throw error;
  }
}

function kindOf(row: Pick<LeadEmailMessage, "direction" | "isAutoReply" | "ueType" | "source" | "sentById">): ConversationMessageKind {
  if (row.direction === "in") return row.isAutoReply ? "auto_reply" : "reply";
  if (row.source === "crm") return "crm_reply";
  return row.ueType === 1 ? "campaign" : "sent";
}

/** A received email a reply can be sent to: it has Instantly's id, the mailbox and a campaign. */
function answerable(row: Pick<LeadEmailMessage, "direction" | "instantlyEmailId" | "mailbox" | "campaignId" | "fromEmail">): boolean {
  return row.direction === "in" && Boolean(row.instantlyEmailId && row.mailbox && row.campaignId && row.fromEmail);
}

/** The lead's address in a conversation must still be one of the lead's own. */
function addressIsLeads(lead: Pick<LeadRow, "workingEmail" | "publishedEmail">, address: string | null): boolean {
  const key = emailKey(address);
  return Boolean(key && (key === emailKey(lead.workingEmail) || key === emailKey(lead.publishedEmail)));
}

/**
 * A lead's Instantly conversation as this person may see it (see the module
 * comment), oldest first, the newest CONVERSATION_LIMIT messages.
 */
export async function getLeadConversation(leadId: string): Promise<LeadConversation> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const db = await getDb();
  const lead = await readLead(db, leadId, false);
  // Unit 3.5 (comments.md rule 4): a rep a live comment mentions reads it too (read-only: `canEdit` below stays false).
  if (!lead || lead.deletedAt || lead.orgDeletedAt || !(await canReadLead(db, user, { id: leadId, assignedRepId: lead.assignedRepId }))) {
    throw new NotFoundError();
  }
  const campaigns = await visibleCampaigns(db, user);
  if (campaigns && campaigns.size === 0) {
    return { leadId, messages: [], more: false, blocked: await emailBlock(db, lead), configured: currentInstantlyClient() !== null };
  }
  const rows = await db
    .select({ message: leadEmailMessages, senderName: users.name, senderEmail: users.email })
    .from(leadEmailMessages)
    .leftJoin(users, eq(leadEmailMessages.sentById, users.id))
    .where(and(eq(leadEmailMessages.leadId, leadId), campaigns ? inArray(leadEmailMessages.campaignId, [...campaigns]) : undefined))
    .orderBy(desc(leadEmailMessages.messageAt), desc(leadEmailMessages.createdAt))
    .limit(CONVERSATION_LIMIT + 1);
  const more = rows.length > CONVERSATION_LIMIT;
  const kept = rows.slice(0, CONVERSATION_LIMIT).reverse();
  const blocked = await emailBlock(db, lead);
  const canEdit = canEditLead(user, lead.assignedRepId);
  const unsubscribed = await unsubscribedAddresses(
    db,
    kept.map((r) => r.message.fromEmail),
  );
  const messages: ConversationMessage[] = kept.map(({ message: m, senderName, senderEmail }) => {
    const kind = kindOf(m);
    const full = (m.bodyText ?? "").slice(0, MESSAGE_TEXT_MAX);
    const { own, quoted } = m.direction === "in" ? splitReply(full) : { own: full.trim(), quoted: null };
    const fromKey = emailKey(m.fromEmail);
    return {
      id: m.id,
      kind,
      direction: m.direction === "in" ? "in" : "out",
      campaignId: m.campaignId,
      campaignName: m.campaignName,
      mailbox: m.mailbox,
      fromEmail: m.fromEmail,
      toEmail: m.toEmail,
      subject: m.subject,
      text: own,
      quoted,
      at: m.messageAt.toISOString(),
      step: m.step,
      sentByName: senderEmail ? displayName({ name: senderName, email: senderEmail }) : null,
      partial: m.source === "webhook",
      canReply:
        canEdit &&
        !blocked &&
        answerable(m) &&
        addressIsLeads(lead, m.fromEmail) &&
        !(fromKey && unsubscribed.has(fromKey)),
    };
  });
  return { leadId, messages, more, blocked, configured: currentInstantlyClient() !== null };
}

/**
 * Unit 2.13 (done rule phase2-followups.md 6): "Check Instantly"'s cooldown,
 * per person, in this server instance's memory (like the N8N limits; with
 * several instances each has its own count). Only `refreshLeadConversation`
 * takes from it; the read after a reply webhook never does. Kept on
 * globalThis, like the event bus (src/server/events.ts): Server Actions can be
 * compiled into separate module graphs, and hot reloads re-evaluate modules,
 * but there must be one count per instance.
 */
const globalForRefreshes = globalThis as typeof globalThis & { __properlyprConversationRefreshes?: RefreshLimiter };
const conversationRefreshes = (globalForRefreshes.__properlyprConversationRefreshes ??= new RefreshLimiter());

/** Forgets every "Check Instantly" cooldown (tests). */
export function resetConversationRefreshLimits(): void {
  conversationRefreshes.reset();
}

/**
 * "Check Instantly" on the record: reads every campaign conversation with the
 * lead's working and published email from Instantly now. Anyone who may see
 * the lead; what they then see follows the campaign rule, and so do the
 * counts it answers with (the messages this person sees now, and how many of
 * them are new).
 *
 * Cooldown (unit 2.13): once the request is known to be one Instantly would
 * be asked (signed in, Instantly set up, the lead visible, an address to look
 * for), a check counts against the person's limits, whatever Instantly then
 * answers: one per lead per 30 s, ten a minute across leads. A refused check
 * asks Instantly nothing and throws `RateLimitedError` with the wait.
 */
export async function refreshLeadConversation(
  leadId: string,
  deps: { client?: InstantlyClient | null; waitMs?: number; log?: RepliesLog; now?: number } = {},
): Promise<{ messages: number; added: number }> {
  const user = await requireUser();
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const client = deps.client === undefined ? currentInstantlyClient() : deps.client;
  if (!client) throw new NotConfiguredError(INSTANTLY_NOT_CONFIGURED_MESSAGE);
  const db = await getDb();
  const lead = await readLead(db, leadId, false);
  if (!lead || lead.deletedAt || lead.orgDeletedAt || !canViewLead(user, lead.assignedRepId)) throw new NotFoundError();
  const addresses = [...new Set([emailKey(lead.workingEmail), emailKey(lead.publishedEmail)].filter((a): a is string => a !== null))];
  if (!addresses.length) throw new InvalidInputError("This lead has no email address to look for in Instantly.");
  const allowed = conversationRefreshes.take(user.id, leadId, deps.now ?? Date.now());
  if (!allowed.ok) {
    const seconds = waitSeconds(allowed.waitMs);
    throw new RateLimitedError(refreshRefusalReason(allowed.limit), seconds, refreshRefusalMessage(allowed.limit, seconds));
  }
  // What it says is counted in what this person sees: a rep, the campaigns assigned to them.
  const campaigns = await visibleCampaigns(db, user);
  const visibleIds = async () =>
    campaigns && campaigns.size === 0
      ? new Set<string>()
      : new Set(
          (
            await db
              .select({ id: leadEmailMessages.id })
              .from(leadEmailMessages)
              .where(and(eq(leadEmailMessages.leadId, leadId), campaigns ? inArray(leadEmailMessages.campaignId, [...campaigns]) : undefined))
          ).map((r) => r.id),
        );
  const before = await visibleIds();
  for (const address of addresses) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<ThreadResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ status: "failed", messages: 0, added: 0, usedFallback: false, error: "Instantly is slow to answer. Try again in a minute." }),
        deps.waitMs ?? REFRESH_WAIT_MS,
      );
    });
    const result = await Promise.race([
      storeInstantlyThread(db, client, { leadIds: [leadId], address, campaignId: null, campaignName: null, webhookEventId: null, fallback: null }, { log: deps.log }),
      slow,
    ]).finally(() => clearTimeout(timer));
    if (result.status === "failed") throw new InstantlyApiError("rejected", result.error ?? "Instantly couldn't be read.");
  }
  const after = await visibleIds();
  return { messages: after.size, added: [...after].filter((id) => !before.has(id)).length };
}

// --- Answering a reply ------------------------------------------------------------------------

type Target = { message: LeadEmailMessage; lead: LeadRow };

async function readTarget(reader: Reader, messageId: string, lock: boolean): Promise<Target | null> {
  const [message] = await reader.select().from(leadEmailMessages).where(eq(leadEmailMessages.id, messageId)).limit(1);
  if (!message) return null;
  const lead = await readLead(reader, message.leadId, lock);
  return lead ? { message, lead } : null;
}

/** Whether this person may use this campaign: admins any, a rep the ones assigned to them (unit 2.8). */
async function mayUseCampaign(reader: Reader, user: CurrentUser, campaignId: string): Promise<boolean> {
  if (user.role === "admin") return true;
  const [row] = await reader
    .select({ id: instantlyCampaignReps.id })
    .from(instantlyCampaignReps)
    .where(and(eq(instantlyCampaignReps.campaignId, campaignId), eq(instantlyCampaignReps.userId, user.id)))
    .limit(1);
  return Boolean(row);
}

const NOT_ANSWERABLE =
  "This email can't be answered from the CRM: Instantly's copy of it hasn't been read yet. Press “Check Instantly” on the record, then reply.";

/**
 * Every check before a reply, in order; throws the first refusal. Run once
 * before Instantly is asked anything and again under the lead's lock.
 */
async function checkReply(reader: Reader, user: CurrentUser, target: Target | null): Promise<{ toEmail: string; mailbox: string }> {
  if (!target) throw new NotFoundError();
  const { message, lead } = target;
  if (lead.deletedAt || lead.orgDeletedAt || !canEditLead(user, lead.assignedRepId)) throw new NotFoundError();
  // Unit 2.8's rule: a rep replies only in a campaign assigned to them.
  if (message.campaignId && !(await mayUseCampaign(reader, user, message.campaignId))) {
    throw new ForbiddenError("That campaign isn't assigned to you, so you can't reply in it. An admin assigns campaigns on Settings → Instantly.");
  }
  if (!answerable(message)) throw new InvalidInputError(NOT_ANSWERABLE);
  // Done rules all-features 2 and 5, instantly 1 and 4, email 3: do not call, paused, Trash, do not email, Email allowed No.
  await assertEmailAllowed(reader, lead.id);
  const toEmail = emailKey(message.fromEmail)!;
  if (!addressIsLeads(lead, toEmail)) {
    throw new InvalidInputError(
      `This conversation is with ${toEmail}, which isn't this lead's email any more, so the CRM won't reply to it.`,
    );
  }
  // The address, and the lead's working email if it is another one, unsubscribed on no lead.
  await assertAddressNotUnsubscribed(reader, toEmail);
  const working = emailKey(lead.workingEmail);
  if (working && working !== toEmail) await assertAddressNotUnsubscribed(reader, working);
  return { toEmail, mailbox: lower(message.mailbox) };
}

/** What the reply composer shows when it opens. Reads only. */
export async function getInstantlyReplyInfo(messageId: string): Promise<InstantlyReplyInfo> {
  const user = await requireUser();
  if (typeof messageId !== "string" || !isUuid(messageId)) throw new NotFoundError();
  const db = await getDb();
  const target = await readTarget(db, messageId, false);
  if (!target || target.lead.deletedAt || target.lead.orgDeletedAt || !canEditLead(user, target.lead.assignedRepId)) {
    throw new NotFoundError();
  }
  const { message, lead } = target;
  if (message.campaignId && !(await mayUseCampaign(db, user, message.campaignId))) {
    throw new ForbiddenError("That campaign isn't assigned to you, so you can't reply in it. An admin assigns campaigns on Settings → Instantly.");
  }
  if (!answerable(message)) throw new InvalidInputError(NOT_ANSWERABLE);
  let blocked: string | null = null;
  try {
    await checkReply(db, user, target);
  } catch (error) {
    if (error instanceof DoNotCallError || error instanceof DoNotEmailError || error instanceof InvalidInputError) blocked = error.message;
    else throw error;
  }
  return {
    messageId,
    leadId: lead.id,
    organizationName: lead.organizationName,
    campaignName: message.campaignName,
    fromMailbox: lower(message.mailbox),
    toEmail: lower(message.fromEmail),
    toName: lead.personName?.trim() || null,
    subject: replySubject(message.subject),
    blocked,
  };
}

/** The rep's words for an Instantly failure while sending a reply. Nothing was recorded in any of these cases. */
export function replyFailure(error: InstantlyApiError): InstantlyApiError {
  const unsure =
    "It may still have gone out: check the conversation in Instantly's Unibox before sending it again.";
  switch (error.kind) {
    case "uncertain":
    case "timeout":
    case "network":
      return new InstantlyApiError(error.kind, `Instantly didn't confirm the reply, so the CRM didn't record it. ${unsure}`, error.status);
    case "server":
      return new InstantlyApiError(
        "server",
        `Instantly had a problem (HTTP ${error.status ?? "5xx"}), so the CRM didn't record the reply. ${unsure}`,
        error.status,
      );
    case "auth":
      return new InstantlyApiError(
        "auth",
        `The reply wasn't sent: Instantly refused the CRM's API key (HTTP ${error.status ?? 401}). An admin needs to check INSTANTLY_API_KEY and its emails:create scope.`,
        error.status,
      );
    case "plan":
      return new InstantlyApiError("plan", "The reply wasn't sent: Instantly says the workspace has no active paid plan (HTTP 402).", 402);
    case "rate_limited":
      return new InstantlyApiError("rate_limited", "The reply wasn't sent: Instantly's rate limit was reached. Wait a minute and press Send again.", 429);
    default:
      return new InstantlyApiError(error.kind, `The reply wasn't sent. ${error.message}`, error.status);
  }
}

async function sentWithKey(reader: Reader, sendKey: string) {
  const [row] = await reader.select().from(leadEmailMessages).where(eq(leadEmailMessages.sendKey, sendKey)).limit(1);
  return row ?? null;
}

function sentView(row: LeadEmailMessage, already: boolean): InstantlyReplySentView {
  return {
    sentAt: row.messageAt.toISOString(),
    subject: row.subject ?? "",
    fromMailbox: row.mailbox ?? "",
    toEmail: row.toEmail ?? "",
    already,
  };
}

/**
 * Answers a received campaign email through Instantly (see the module
 * comment). `sendKey` is the reply box's key for this draft: the same key
 * again sends nothing and answers with the first send. Throws NotFoundError,
 * ForbiddenError, InvalidInputError, DoNotCallError (and OutreachPausedError),
 * DoNotEmailError (and AddressUnsubscribedError), NotConfiguredError or
 * InstantlyApiError (in the rep's words); in every one of those cases nothing
 * was recorded as sent.
 */
export async function sendInstantlyReply(
  messageId: string,
  draft: { subject?: unknown; body?: unknown },
  sendKey: string,
  deps: { client?: InstantlyClient | null; now?: () => number } = {},
): Promise<InstantlyReplySentView> {
  const user = await requireUser();
  if (typeof messageId !== "string" || !isUuid(messageId)) throw new NotFoundError();
  if (typeof sendKey !== "string" || !isUuid(sendKey)) throw new InvalidInputError("Open the reply again and press Send.");
  const checked = checkDraft(draft ?? {});
  if (!checked.ok) throw new InvalidInputError(checked.error);
  const { subject, body } = checked.draft;
  const client = deps.client === undefined ? currentInstantlyClient() : deps.client;
  if (!client) throw new NotConfiguredError(INSTANTLY_NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const db = await getDb();

  // The same request again (a retry after a lost answer): it was sent once; nothing goes out twice.
  const earlier = await sentWithKey(db, sendKey);
  if (earlier) {
    if (earlier.sentById !== user.id || earlier.inReplyToId !== messageId) throw new InvalidInputError("Open the reply again and press Send.");
    return sentView(earlier, true);
  }

  // A first look, so a reply that would be refused costs no Instantly call at all.
  await checkReply(db, user, await readTarget(db, messageId, false));
  await client.ready();

  let outcome;
  try {
    outcome = await db.transaction(async (tx) => {
      const target = await readTarget(tx, messageId, true);
      // Under the lead's lock: a second request with this key waited for the first and finds it here.
      const done = await sentWithKey(tx, sendKey);
      if (done) {
        if (done.sentById !== user.id || done.inReplyToId !== messageId) throw new InvalidInputError("Open the reply again and press Send.");
        return { row: done, applied: null, already: true };
      }
      const { toEmail, mailbox } = await checkReply(tx, user, target);
      const { message, lead } = target!;

      // Done rule instantly.md 6: the timeline says who replied and how; nothing else about the lead changes.
      const applied = await applyLeadChangeInTx(tx, user, lead.id, (current) => ({
        set: {},
        history: {
          kind: "instantly_reply_sent",
          fromStatus: current.status,
          toStatus: current.status,
          source: "manual",
          note: instantlyReplyNote(subject, mailbox, toEmail, message.campaignName),
        },
      }));

      const sent = await client.replyToEmail({
        replyToUuid: message.instantlyEmailId!,
        eaccount: mailbox,
        subject,
        text: body,
        html: replyHtml(body),
      });

      const sentAt = new Date(now());
      const values = {
        leadId: lead.id,
        campaignId: message.campaignId,
        campaignName: message.campaignName,
        instantlyEmailId: sent.id,
        threadId: sent.threadId ?? message.threadId,
        mailbox,
        direction: "out" as const,
        ueType: 3,
        fromEmail: mailbox,
        toEmail,
        subject,
        bodyText: body,
        bodyHtml: replyHtml(body),
        messageAt: sentAt,
        source: "crm" as const,
        sentById: user.id,
        historyId: applied.row?.id ?? null,
        inReplyToId: message.id,
        sendKey,
      };
      const [row] = sent.id
        ? await tx
            .insert(leadEmailMessages)
            .values(values)
            .onConflictDoUpdate({
              // Instantly's copy was read in the meantime: it becomes the CRM's reply.
              target: [leadEmailMessages.leadId, leadEmailMessages.instantlyEmailId],
              targetWhere: sql`${leadEmailMessages.instantlyEmailId} is not null`,
              set: { source: "crm", sentById: user.id, historyId: values.historyId, inReplyToId: message.id, sendKey, bodyText: body, updatedAt: new Date() },
            })
            .returning()
        : await tx.insert(leadEmailMessages).values(values).returning();
      return { row, applied, already: false };
    });
  } catch (error) {
    if (error instanceof InstantlyApiError) throw replyFailure(error);
    throw error;
  }

  if (outcome.applied) {
    // Committed: sent and recorded. A failed publish only costs open screens the live update.
    try {
      await publishAppliedChange(db, user, outcome.row.leadId, outcome.applied);
    } catch (error) {
      console.error("Instantly reply sent and recorded, but the change wasn't published", error instanceof Error ? error.name : "error");
    }
  }
  return sentView(outcome.row, outcome.already);
}
