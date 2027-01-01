import { and, asc, desc, eq, ilike, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leadContacts, leads, organizations, outreachLog, reviewItems, users } from "@/db/schema";
import {
  ADDRESS_INPUT_ERROR,
  DIAL_INPUT_ERROR,
  DOCK_REFUSALS,
  DOCK_SEARCH_LIMIT,
  DOCK_SEARCH_MIN,
  OUTREACH_LOG_LIMIT,
  dockPhoneDigits,
  parseAddressInput,
  parseDialInput,
  type DockCallResult,
  type DockChannel,
  type DockEmailSent,
  type DockSuggestion,
  type OutreachLogEntry,
} from "@/lib/dock";
import { justCallDialTargets } from "@/lib/click-to-call";
import { checkDraft, type ComposeInfo } from "@/lib/email";
import { isUuid } from "@/lib/lead-query";
import { formatPhone } from "@/lib/phone";
import { isSharedSenderPerson, SHARED_SENDER_EMAIL, SHARED_SENDER_NAME } from "@/lib/shared-sender";
import { appendSignature } from "@/lib/signature";
import { requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { dialBases, startJustCallCall } from "./click-to-call";
import { loadSignature } from "./company-settings";
import { accessForSending, rethrowFailedSend, sendLeadEmail, sendThroughGmail } from "./email";
import { buildMessage, InvalidAddressError, isPlainAddress, toBase64Url } from "./email-message";
import {
  AddressUnsubscribedError,
  ConflictError,
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  NotConfiguredError,
  OutreachPausedError,
} from "./errors";
import { GmailNotConnectedError, hasSharedMailbox, markSharedMailboxUsed } from "./gmail-connect";
import { currentGoogleClient, GOOGLE_NOT_CONFIGURED_MESSAGE, type GoogleClient } from "./google-api";
import { canViewLead } from "./lead-access";
import type { Tx } from "./leads";
import { DNC_PHONE_REASON, unsubscribedAddresses } from "./outreach";
import { contactIdForEmail, contactIdForPhone, leadHasEmail, leadHasPhone } from "./contact-store";

/**
 * The always-on dock for calling and email (unit 2.14; docs/done/dock.md,
 * docs/architecture.md "Always-on dock (unit 2.14)").
 *
 * Suggestions (`searchDock`): leads the person may see (admins all, reps
 * their own and unassigned ones; never Trash), by organization, contact
 * name, working email or phone digits; at most eight. A lead that may not be
 * called (or emailed) comes back with `blocked` set, and the dock won't let
 * it be picked. The published email candidate is never offered as an
 * address (it isn't verified).
 *
 * Before anything goes out (rule 3), the typed number or address is looked
 * up across **every** lead, Trash and other reps' leads included:
 *  - a do-not-call, paused or trashed lead with it (for email also a
 *    do-not-email or "Email allowed = No" lead, or an address that
 *    unsubscribed anywhere) → refused, with the reason;
 *  - it belongs only to leads the person may not see → refused without
 *    naming the lead ("That number belongs to a lead assigned to another rep.");
 *  - it belongs to a lead the person may see → that lead's own path, exactly
 *    as the record's Call and Email buttons (`startJustCallCall`,
 *    `sendLeadEmail`): the same lock, guard, timeline row and (for calls) the
 *    unit 2.11 claim. Several such leads: the one picked, else the oldest
 *    (as the JustCall webhook matches calls);
 *  - an address that is only a lead's published email candidate → refused
 *    (it isn't verified; "Use as working email" on the record first);
 *  - it matches nothing → allowed, and recorded in the person's own history
 *    (`outreach_log`, which names them), not on any lead (rule 4). Email to
 *    such an address goes, like every email, only from the shared mailbox
 *    (unit 2.15, shared-sender.md rule 1, which supersedes dock.md rule 5's
 *    sending account), as `Hunza Khan <hunza.k@properlypr.com>` with his
 *    signature (unit 3.23, sender-identity.md rules 1 and 2).
 * A refusal records nothing and asks JustCall and Google nothing.
 */

type Reader = Database | Tx;

/** An open `dnc_phone` Review item on the row's lead (outreach paused), as SQL. */
const pausedSql = sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id} and ${reviewItems.reason} = ${DNC_PHONE_REASON} and ${reviewItems.resolvedAt} is null)`;

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Not in Trash, and a lead this person may see (the same rule as `canViewLead`). */
function visibleTo(user: CurrentUser): SQL {
  const conditions: (SQL | undefined)[] = [isNull(leads.deletedAt), isNull(organizations.deletedAt)];
  if (user.role !== "admin") conditions.push(or(isNull(leads.assignedRepId), eq(leads.assignedRepId, user.id)));
  return and(...conditions)!;
}

/** Suggestions for the dock's number (`call`) or To (`email`) field. */
export async function searchDock(q: unknown, channel: unknown): Promise<DockSuggestion[]> {
  const user = await requireUser();
  const term = typeof q === "string" ? q.trim().slice(0, 100) : "";
  const mode: DockChannel = channel === "email" ? "email" : "call";
  if (term.length < DOCK_SEARCH_MIN) return [];
  const db = await getDb();
  const pattern = `%${escapeLike(term)}%`;
  const prefix = `${escapeLike(term)}%`;
  const digits = dockPhoneDigits(term);
  // Unit 3.10 (several-contacts.md 3): one suggestion per contact (a lead with no contact is one suggestion
  // with its own fields), matched on the organization or any contact's name, email or phone.
  const personName = sql<string | null>`case when ${leadContacts.id} is null then ${leads.personName} else ${leadContacts.name} end`;
  const phone = sql<string | null>`case when ${leadContacts.id} is null then ${leads.phone} else ${leadContacts.phone} end`;
  const workingEmail = sql<string | null>`case when ${leadContacts.id} is null then ${leads.workingEmail} else ${leadContacts.email} end`;
  const rows = await db
    .select({
      leadId: leads.id,
      contactId: leadContacts.id,
      organizationName: organizations.name,
      personName,
      phone,
      workingEmail,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      paused: pausedSql.mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(leadContacts, eq(leadContacts.leadId, leads.id))
    .where(
      and(
        visibleTo(user),
        or(
          ilike(organizations.name, pattern),
          ilike(personName, pattern),
          ilike(workingEmail, pattern),
          digits !== null ? like(phone, `%${digits}%`) : undefined,
        ),
      ),
    )
    .orderBy(
      sql`case when ${organizations.name} ilike ${prefix} or ${personName} ilike ${prefix} then 0 else 1 end`,
      asc(organizations.name),
      asc(leads.id),
      desc(sql`coalesce(${leadContacts.isPrimary}, true)`),
      asc(leadContacts.createdAt),
    )
    .limit(DOCK_SEARCH_LIMIT);

  const unsubscribed = mode === "email" ? await unsubscribedAddresses(db, rows.map((r) => r.workingEmail)) : new Set<string>();
  return rows.map((r) => {
    const workingEmail = r.workingEmail?.trim() || null;
    let blocked: string | null = null;
    if (r.doNotCall) blocked = "Do not call";
    else if (r.paused) blocked = "Outreach paused";
    else if (mode === "call") blocked = r.phone ? null : "No phone number";
    else if (r.doNotEmail) blocked = "Do not email";
    else if (r.emailAllowed === "no") blocked = "Email allowed: No";
    else if (!workingEmail) blocked = "No working email";
    else if (unsubscribed.has(workingEmail.toLowerCase())) blocked = "Unsubscribed";
    return {
      leadId: r.leadId,
      contactId: r.contactId ?? null,
      organizationName: r.organizationName,
      personName: r.personName?.trim() || null,
      phone: r.phone,
      phoneDisplay: r.phone ? formatPhone(r.phone) : null,
      workingEmail,
      blocked,
    };
  });
}

type Route = { kind: "lead"; leadId: string; organizationName: string } | { kind: "none" };

/** Of the leads the person may see, the one they picked, else the oldest (rows come oldest first). */
function pick<T extends { id: string; organizationName: string }>(visible: T[], hint: string | null): Route {
  const chosen = visible.find((r) => r.id === hint) ?? visible[0];
  return { kind: "lead", leadId: chosen.id, organizationName: chosen.organizationName };
}

/**
 * Where a typed number goes (see the module comment): refused, a lead's own
 * Call, or nowhere (allowed, unmatched). Looks across every lead.
 */
async function routeNumber(reader: Reader, user: CurrentUser, phone: string, hint: string | null): Promise<Route> {
  const rows = await reader
    .select({
      id: leads.id,
      organizationName: organizations.name,
      assignedRepId: leads.assignedRepId,
      doNotCall: leads.doNotCall,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      paused: pausedSql.mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    // Unit 3.10 (several-contacts.md 6): any contact's number, so a do-not-call lead's second number is refused too.
    .where(leadHasPhone(phone))
    .orderBy(asc(leads.createdAt), asc(leads.id));
  if (rows.some((r) => r.doNotCall)) throw new DoNotCallError(DOCK_REFUSALS.callDoNotCall);
  if (rows.some((r) => r.paused)) throw new OutreachPausedError(DOCK_REFUSALS.callPaused);
  if (rows.some((r) => r.deletedAt || r.orgDeletedAt)) throw new ForbiddenError(DOCK_REFUSALS.callTrash);
  if (!rows.length) return { kind: "none" };
  const visible = rows.filter((r) => canViewLead(user, r.assignedRepId));
  if (!visible.length) throw new ForbiddenError(DOCK_REFUSALS.callOtherRep);
  return pick(visible, hint);
}

/**
 * The dock's Call: a typed (or picked) number. A number of a lead the person
 * may see goes through that lead's own click-to-call (`startJustCallCall`:
 * lock, outreach guard, "Call started by …" row, the 2.11 claim); a number no
 * lead has is recorded in the person's own history. Throws on a refusal, in
 * which case nothing was recorded.
 */
export async function startDockCall(input: { number?: unknown; leadId?: unknown }): Promise<DockCallResult> {
  const user = await requireUser();
  const phone = typeof input?.number === "string" ? parseDialInput(input.number) : null;
  if (!phone) throw new InvalidInputError(DIAL_INPUT_ERROR);
  const hint = typeof input.leadId === "string" && isUuid(input.leadId) ? input.leadId : null;
  const db = await getDb();

  const route = await routeNumber(db, user, phone, hint);
  if (route.kind === "lead") {
    // Unit 3.10: the contact whose number was typed (the lead's own Call, to that contact).
    const contactId = await contactIdForPhone(db, route.leadId, phone);
    const result = await startJustCallCall(route.leadId, contactId ? { contactId } : { phone });
    return {
      number: result.number,
      phoneDisplay: result.phoneDisplay,
      webDialerUrl: result.webDialerUrl,
      appUrl: result.appUrl,
      matched: { leadId: result.leadId, organizationName: result.organizationName },
      lead: result.lead,
    };
  }

  await db.transaction(async (tx) => {
    // Again, in the transaction that records it: a lead given this number a moment ago takes its own path.
    if ((await routeNumber(tx, user, phone, null)).kind !== "none") {
      throw new ConflictError("That number was just added to a lead. Press Call again.");
    }
    await tx.insert(outreachLog).values({ userId: user.id, userEmail: user.email, channel: "call", phone, at: new Date() });
    // Unit 6.3 (done rule platform.md 7): a call from the dock to a number no lead has.
    await audit(tx, { actor: user, action: "dock.call_started", target: { type: "outreach", label: formatPhone(phone) }, details: { phone } });
  });
  return { ...justCallDialTargets(phone, dialBases()), phoneDisplay: formatPhone(phone), matched: null, lead: null };
}

/**
 * Where a typed address goes (see the module comment). Compares trimmed and
 * ignoring case, against working emails and published candidates of every lead.
 */
async function routeAddress(reader: Reader, user: CurrentUser, email: string, hint: string | null): Promise<Route> {
  const working = sql`lower(btrim(${leads.workingEmail}))`;
  // Unit 3.10: any contact's email is an address of the lead as its working email is (both are sent to).
  const contactHas = sql`exists (select 1 from ${leadContacts} lc where lc.lead_id = ${leads.id} and lower(btrim(lc.email)) = ${email})`;
  const rows = await reader
    .select({
      id: leads.id,
      organizationName: organizations.name,
      assignedRepId: leads.assignedRepId,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      paused: pausedSql.mapWith(Boolean),
      isWorking: sql<boolean>`(coalesce(${working} = ${email}, false) or ${contactHas})`.mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(leadHasEmail([email]))
    .orderBy(asc(leads.createdAt), asc(leads.id));
  if (rows.some((r) => r.doNotCall)) throw new DoNotCallError(DOCK_REFUSALS.emailDoNotCall);
  if (rows.some((r) => r.paused)) throw new OutreachPausedError(DOCK_REFUSALS.emailPaused);
  if (rows.some((r) => r.deletedAt || r.orgDeletedAt)) throw new ForbiddenError(DOCK_REFUSALS.emailTrash);
  if (rows.some((r) => r.doNotEmail)) throw new DoNotEmailError(DOCK_REFUSALS.emailDoNotEmail);
  if (rows.some((r) => r.emailAllowed === "no")) throw new DoNotEmailError(DOCK_REFUSALS.emailNotAllowed);
  if ((await unsubscribedAddresses(reader, [email])).size) throw new AddressUnsubscribedError(DOCK_REFUSALS.emailUnsubscribed);
  if (!rows.length) return { kind: "none" };
  const owned = rows.filter((r) => r.isWorking);
  const pool = owned.length ? owned : rows;
  const visible = pool.filter((r) => canViewLead(user, r.assignedRepId));
  if (!visible.length) throw new ForbiddenError(DOCK_REFUSALS.emailOtherRep);
  // Only a published candidate: not verified, so not an address the CRM sends to.
  if (!owned.length) throw new InvalidInputError(DOCK_REFUSALS.emailCandidate);
  return pick(visible, hint);
}

/** What the compose panel shows for a new email from the dock (no lead yet): the shared sender, and whether it is connected. */
export async function getDockComposeInfo(): Promise<ComposeInfo> {
  const user = await requireUser();
  const db = await getDb();
  return {
    leadId: "",
    organizationName: "",
    toName: null,
    toEmail: "",
    fromName: SHARED_SENDER_NAME,
    fromEmail: SHARED_SENDER_EMAIL,
    signature: await loadSignature(db),
    connected: await hasSharedMailbox(db),
    canConnect: isSharedSenderPerson(user),
    blocked: null,
  };
}

interface Deps {
  client?: GoogleClient | null;
  now?: () => number;
}

/**
 * The dock's Send: one email to a typed address, from the shared mailbox
 * only. An address of a lead the person may see is sent through that lead's
 * own `sendLeadEmail` (the same checks, timeline row and `lead_emails` row as
 * the record); an address no lead has is sent from the shared mailbox and
 * recorded in the person's own history. Throws on a refusal; then nothing was sent.
 */
export async function sendDockEmail(
  input: { to?: unknown; leadId?: unknown; subject?: unknown; body?: unknown },
  deps: Deps = {},
): Promise<DockEmailSent> {
  const user = await requireUser();
  const email = typeof input?.to === "string" ? parseAddressInput(input.to) : null;
  if (!email || !isPlainAddress(email)) throw new InvalidInputError(ADDRESS_INPUT_ERROR);
  const checked = checkDraft({ subject: input.subject, body: input.body });
  if (!checked.ok) throw new InvalidInputError(checked.error);
  const { subject, body } = checked.draft;
  const client = deps.client === undefined ? currentGoogleClient() : deps.client;
  if (!client) throw new NotConfiguredError(GOOGLE_NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const hint = typeof input.leadId === "string" && isUuid(input.leadId) ? input.leadId : null;
  const db = await getDb();

  const route = await routeAddress(db, user, email, hint);
  if (route.kind === "lead") {
    // Unit 3.10: to the contact whose address was typed.
    const contactId = await contactIdForEmail(db, route.leadId, email);
    const sent = await sendLeadEmail(route.leadId, { subject, body, ...(contactId ? { contactId } : {}) }, { client, now });
    return { ...sent, matched: { leadId: route.leadId, organizationName: route.organizationName } };
  }

  if (!(await hasSharedMailbox(db))) throw new GmailNotConnectedError();
  const access = await accessForSending(db, client, now());
  let sentAt: Date;
  try {
    sentAt = await db.transaction(async (tx) => {
      if ((await routeAddress(tx, user, email, null)).kind !== "none") {
        throw new ConflictError("That address was just added to a lead. Press Send again.");
      }
      // Unit 3.23 (done rule sender-identity.md 2): Hunza Khan's signature under this email too.
      const sentBody = appendSignature(body, await loadSignature(tx));
      let raw: string;
      try {
        raw = toBase64Url(buildMessage({ toName: null, toEmail: email, subject, body: sentBody, date: new Date(now()) }));
      } catch (error) {
        if (error instanceof InvalidAddressError) throw new InvalidInputError(ADDRESS_INPUT_ERROR);
        throw error;
      }
      const sent = await sendThroughGmail(tx, client, access, raw, now);
      const at = new Date(now());
      await tx.insert(outreachLog).values({
        userId: user.id,
        userEmail: user.email,
        channel: "email",
        email,
        subject,
        gmailMessageId: sent.id,
        gmailThreadId: sent.threadId,
        at,
      });
      // Unit 6.3: an email from the dock to an address no lead has. The subject, never the text.
      await audit(tx, { actor: user, action: "dock.email_sent", target: { type: "outreach", label: email }, details: { subject } });
      await markSharedMailboxUsed(tx, sent.mailboxId, at);
      return at;
    });
  } catch (error) {
    return rethrowFailedSend(db, error);
  }
  return { sentAt: sentAt.toISOString(), subject, toEmail: email, fromEmail: SHARED_SENDER_EMAIL, matched: null };
}

const owners = alias(users, "owners");

/**
 * "My calls and emails": the dock's calls and emails that matched no lead,
 * newest first. A rep sees their own; an admin sees everyone's.
 */
export async function listOutreachLog(): Promise<OutreachLogEntry[]> {
  const user = await requireUser();
  const db = await getDb();
  const rows = await db
    .select({
      id: outreachLog.id,
      userId: outreachLog.userId,
      userEmail: outreachLog.userEmail,
      userName: owners.name,
      channel: outreachLog.channel,
      phone: outreachLog.phone,
      email: outreachLog.email,
      subject: outreachLog.subject,
      at: outreachLog.at,
    })
    .from(outreachLog)
    .leftJoin(owners, eq(outreachLog.userId, owners.id))
    .where(user.role === "admin" ? undefined : eq(outreachLog.userId, user.id))
    .orderBy(desc(outreachLog.at), desc(outreachLog.id))
    .limit(OUTREACH_LOG_LIMIT);
  return rows.map((r) => ({
    id: r.id,
    channel: r.channel === "email" ? "email" : "call",
    phoneDisplay: r.phone ? formatPhone(r.phone) : null,
    email: r.email,
    subject: r.subject,
    at: r.at.toISOString(),
    byName: r.userName?.trim() || r.userEmail,
    mine: r.userId === user.id,
  }));
}
