// Unit 8.4: the fixed clock, the calendar's evidence for a meeting slot and its connection.
import { now as clockNow } from "@/lib/clock";
import { slotCalendarSql } from "./meeting-state";
import { companyCalendarState } from "./calendar-connect";
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, type Database } from "@/db/client";
import { leadEmails, leads, organizations, receivedEmailReads, receivedEmails, users } from "@/db/schema";
import { trackStep, type TrackKind, type TrackVariant } from "@/lib/follow-up";
import { salesDayBounds } from "@/lib/obligation";
import type { LeadStatus } from "@/lib/status-values";
import { RESTING_STATUSES } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import {
  obligationDueAt,
  obligationKind,
  obligationOwnerJoin,
  obligationOwners,
  obligationTask,
  obligationTaskJoin,
} from "./obligation";
import { isUuid } from "@/lib/lead-query";
import { senderLine } from "@/lib/mailbox";
import { outreachBlock } from "@/lib/outreach";
import {
  EMAILS_DUE_LIMIT,
  dueAction,
  dueBlocker,
  dueBlockerText,
  duePromise,
  emailStepBlock,
  firstLine,
  easternDayRange,
  UNASSIGNED,
  type DueItem,
  type EmailsDue,
  type InboxEmail,
  type InboxEmailDetail,
  type InboxLead,
  type InboxList,
  type InboxQuery,
  type ThreadMessage,
} from "@/lib/sales-inbox";
import { SHARED_SENDER_FROM } from "@/lib/shared-sender";
import { aiDraftReadySql } from "./ai-draft-ready";
import { requireUser, type CurrentUser } from "./auth";
import { NotFoundError } from "./errors";
import { canEditLead } from "./lead-access";
import { displayName, summaryColumns } from "./lead-summary";
import { visibleTo } from "./leads";

/**
 * The Sales inbox (unit 5.1; done rules docs/done/inbox-templates.md 1–4 and
 * all-features.md; docs/architecture.md "Sales inbox (unit 5.1)").
 *
 * - **Which emails (rules 1 and 4).** The `received_emails` the inbox poll
 *   (unit 5.4) matched or Review attached to a lead: `lead_id` set. Mail that
 *   matched no lead (`lead_id` null, on Review) is never listed. Visibility is
 *   the lead's, through the same `visibleTo` as every lead list
 *   (src/server/leads.ts): admins every lead, reps their own and unassigned
 *   ones; leads and organizations in Trash are left out (as the bell and Today
 *   leave them out of what can be opened and worked).
 * - **Read (rules 1 and 2).** Per person: a `received_email_reads` row for
 *   that person and email. Opening an email marks it read for the person who
 *   opened it; "Mark unread" deletes their row. Nobody else's state changes.
 * - **Answered (rule 2).** Worked out on every read, never stored: a
 *   `lead_emails` row (an email sent from the CRM, which is how Reply sends)
 *   in the same Gmail thread with `sent_at` after the email's `received_at`.
 * - **Emails due (rule 3; Run 2's shared rule).** Each lead's current
 *   obligation (src/server/obligation.ts) when it is a follow-up step that
 *   sends an email (Send info, or the call-and-email Follow up, with an email
 *   template) due before the end of the US Eastern sales day (so today's and
 *   overdue ones), on leads outside Trash and not Closed for now. Run 3
 *   (R05-C): a stopped contact (do not call, paused or do not email) is kept
 *   as a blocked row with no action, where Today leaves it out (open question
 *   340). Reps: their own; admins: everyone's, or one person's.
 *
 * Every function starts with `requireUser()`; an email or step outside the
 * person's view is "not found".
 */

const reps = alias(users, "inbox_reps");
const senders = alias(users, "thread_senders");

const NOT_IN_INBOX = "That email isn't in your inbox. Its lead may be another rep's now, or in Trash.";

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function readSql(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (select 1 from ${receivedEmailReads} where ${receivedEmailReads.receivedEmailId} = ${receivedEmails.id} and ${receivedEmailReads.userId} = ${viewerId})`;
}

/** Rule 2: a reply was sent from the CRM in the email's Gmail thread after it arrived. */
const answeredSql = sql<boolean>`exists (select 1 from ${leadEmails} where ${leadEmails.gmailThreadId} = ${receivedEmails.gmailThreadId} and ${leadEmails.sentAt} > ${receivedEmails.receivedAt})`;

/** Rules 1 and 4: on a lead (never Review's unmatched mail) that this person may see, outside Trash. */
function inInbox(user: Pick<CurrentUser, "id" | "role">): SQL {
  return and(isNotNull(receivedEmails.leadId), visibleTo(user))!;
}

function filtersFor(query: Pick<InboxQuery, "q" | "unanswered" | "rep" | "from" | "to">): SQL | undefined {
  const conditions: (SQL | undefined)[] = [];
  if (query.q) {
    const pattern = `%${escapeLike(query.q)}%`;
    conditions.push(or(ilike(receivedEmails.fromName, pattern), ilike(receivedEmails.fromEmail, pattern), ilike(receivedEmails.subject, pattern)));
  }
  if (query.unanswered) conditions.push(sql`not ${answeredSql}`);
  if (query.rep === UNASSIGNED) conditions.push(isNull(leads.assignedRepId));
  else if (query.rep && isUuid(query.rep)) conditions.push(eq(leads.assignedRepId, query.rep));
  const { start, end } = easternDayRange(query.from, query.to);
  if (start) conditions.push(gte(receivedEmails.receivedAt, start));
  if (end) conditions.push(lt(receivedEmails.receivedAt, end));
  return conditions.length ? and(...conditions) : undefined;
}

function emailColumns(viewerId: string) {
  return {
    id: receivedEmails.id,
    leadId: leads.id,
    organizationName: organizations.name,
    personName: leads.personName,
    assignedRepId: leads.assignedRepId,
    repName: reps.name,
    repEmail: reps.email,
    emailAllowed: leads.emailAllowed,
    doNotEmail: leads.doNotEmail,
    doNotCall: leads.doNotCall,
    dncPhoneReviewOpen: summaryColumns.dncPhoneReviewOpen,
    fromName: receivedEmails.fromName,
    fromEmail: receivedEmails.fromEmail,
    subject: receivedEmails.subject,
    receivedAt: receivedEmails.receivedAt,
    attachmentNames: receivedEmails.attachmentNames,
    read: readSql(viewerId).mapWith(Boolean),
    answered: answeredSql.mapWith(Boolean),
  };
}

type EmailRow = {
  id: string;
  leadId: string;
  organizationName: string;
  personName: string | null;
  assignedRepId: string | null;
  repName: string | null;
  repEmail: string | null;
  emailAllowed: InboxLead["emailAllowed"];
  doNotEmail: boolean;
  doNotCall: boolean;
  dncPhoneReviewOpen: boolean;
  fromName: string | null;
  fromEmail: string;
  subject: string;
  receivedAt: Date;
  attachmentNames: string[] | null;
  read: boolean;
  answered: boolean;
};

function toInboxEmail(row: EmailRow, text: string | null, user: Pick<CurrentUser, "id" | "role">): InboxEmail {
  return {
    id: row.id,
    lead: {
      id: row.leadId,
      organizationName: row.organizationName,
      personName: row.personName,
      assignedRepId: row.assignedRepId,
      assignedRepName: row.repEmail ? displayName({ name: row.repName, email: row.repEmail }) : null,
      emailAllowed: row.emailAllowed ?? "unknown",
      doNotEmail: Boolean(row.doNotEmail),
      outreachBlock: outreachBlock({ doNotCall: Boolean(row.doNotCall), dncPhoneReviewOpen: Boolean(row.dncPhoneReviewOpen) }),
      canEdit: canEditLead(user, row.assignedRepId),
    },
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    subject: row.subject,
    firstLine: firstLine(text),
    receivedAt: row.receivedAt.toISOString(),
    read: row.read,
    answered: row.answered,
    attachmentCount: Array.isArray(row.attachmentNames) ? row.attachmentNames.length : 0,
  };
}

/**
 * Rule 1: the person's inbox, newest first, with the filters (unanswered,
 * rep, date) and the search (sender and subject). At most `limit` emails;
 * `total` counts all that match, `unread` all this person hasn't read.
 */
export async function listInbox(query: Pick<InboxQuery, "q" | "unanswered" | "rep" | "from" | "to" | "limit">): Promise<InboxList> {
  const user = await requireUser();
  const db = await getDb();
  return loadInbox(db, user, query);
}

export async function loadInbox(
  db: Database,
  user: Pick<CurrentUser, "id" | "role">,
  query: Pick<InboxQuery, "q" | "unanswered" | "rep" | "from" | "to" | "limit">,
): Promise<InboxList> {
  const rows = await db
    .select({
      ...emailColumns(user.id),
      // Only the start of the text is needed for the first line.
      head: sql<string | null>`left(${receivedEmails.bodyText}, 2000)`,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(receivedEmails)
    .innerJoin(leads, eq(receivedEmails.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(reps, eq(leads.assignedRepId, reps.id))
    .where(and(inInbox(user), filtersFor(query)))
    .orderBy(desc(receivedEmails.receivedAt), desc(receivedEmails.id))
    .limit(query.limit);
  return {
    emails: rows.map((r) => toInboxEmail(r as EmailRow, r.head, user)),
    total: rows[0]?.total ?? 0,
    unread: await loadUnreadCount(db, user),
    limit: query.limit,
  };
}

/**
 * Unit 4.2 (the Overview's follow-up health, reporting.md 5 and 6): replies
 * unanswered, as the inbox's Unanswered filter lists them (rule 2), per lead
 * rep (`null` for unassigned leads), with every lead outside Trash counted
 * (an admin's inbox). The Overview links each number to
 * `/sales-inbox?unanswered=1&rep=…`, which lists exactly these emails; it
 * shows a rep only their own count and the team average. Reads only.
 */
export async function countUnansweredByRep(db: Database): Promise<{ byRep: Map<string | null, number>; total: number }> {
  const rows = await db
    .select({ repId: leads.assignedRepId, n: sql<number>`count(*)`.mapWith(Number) })
    .from(receivedEmails)
    .innerJoin(leads, eq(receivedEmails.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    // `inInbox` for an admin: on a lead, lead and organization outside Trash.
    .where(
      and(
        isNotNull(receivedEmails.leadId),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        filtersFor({ q: "", unanswered: true, rep: null, from: null, to: null }),
      ),
    )
    .groupBy(leads.assignedRepId);
  const byRep = new Map<string | null, number>();
  let total = 0;
  for (const row of rows) {
    byRep.set(row.repId, row.n);
    total += row.n;
  }
  return { byRep, total };
}

/** How many emails in the person's inbox they haven't read (whatever the filters). */
export async function loadUnreadCount(db: Database, user: Pick<CurrentUser, "id" | "role">): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(receivedEmails)
    .innerJoin(leads, eq(receivedEmails.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(inInbox(user), sql`not ${readSql(user.id)}`));
  return row?.n ?? 0;
}

export async function countInboxUnread(): Promise<number> {
  const user = await requireUser();
  return loadUnreadCount(await getDb(), user);
}

/**
 * Rule 2: one email of the person's inbox, with its whole text and the thread
 * on its lead (the emails in the same Gmail thread on that lead, received and
 * sent from the CRM, oldest first). Reading it doesn't mark it read: the
 * screen does that when it is opened (`markInboxEmailRead`), so a prefetch or
 * a refresh never does. NotFoundError when it isn't in the person's inbox.
 */
export async function getInboxEmail(emailId: unknown): Promise<InboxEmailDetail> {
  const user = await requireUser();
  const db = await getDb();
  return loadInboxEmail(db, user, emailId);
}

export async function loadInboxEmail(db: Database, user: Pick<CurrentUser, "id" | "role">, emailId: unknown): Promise<InboxEmailDetail> {
  if (typeof emailId !== "string" || !isUuid(emailId)) throw new NotFoundError(NOT_IN_INBOX);
  const [row] = await db
    .select({
      ...emailColumns(user.id),
      bodyText: receivedEmails.bodyText,
      replyToEmail: receivedEmails.replyToEmail,
      toEmails: receivedEmails.toEmails,
      threadId: receivedEmails.gmailThreadId,
      answeredAt: sql<string | null>`(select min(${leadEmails.sentAt}) from ${leadEmails} where ${leadEmails.gmailThreadId} = ${receivedEmails.gmailThreadId} and ${leadEmails.sentAt} > ${receivedEmails.receivedAt})`,
    })
    .from(receivedEmails)
    .innerJoin(leads, eq(receivedEmails.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(reps, eq(leads.assignedRepId, reps.id))
    .where(and(eq(receivedEmails.id, emailId), inInbox(user)))
    .limit(1);
  if (!row) throw new NotFoundError(NOT_IN_INBOX);
  const email = toInboxEmail(row as EmailRow, row.bodyText, user);

  // The thread on this lead: the emails it sent in this Gmail thread and the ones sent to it from the CRM.
  const [received, sent] = await Promise.all([
    db
      .select({
        id: receivedEmails.id,
        at: receivedEmails.receivedAt,
        fromName: receivedEmails.fromName,
        fromEmail: receivedEmails.fromEmail,
        toEmails: receivedEmails.toEmails,
        subject: receivedEmails.subject,
        text: receivedEmails.bodyText,
        attachmentNames: receivedEmails.attachmentNames,
      })
      .from(receivedEmails)
      .where(and(eq(receivedEmails.leadId, row.leadId), eq(receivedEmails.gmailThreadId, row.threadId)))
      .orderBy(desc(receivedEmails.receivedAt))
      .limit(50),
    db
      .select({
        id: leadEmails.id,
        at: leadEmails.sentAt,
        toEmail: leadEmails.toEmail,
        subject: leadEmails.subject,
        text: leadEmails.bodyText,
        senderName: senders.name,
        senderEmail: senders.email,
      })
      .from(leadEmails)
      .leftJoin(senders, eq(leadEmails.sentById, senders.id))
      .where(and(eq(leadEmails.leadId, row.leadId), eq(leadEmails.gmailThreadId, row.threadId)))
      .orderBy(desc(leadEmails.sentAt))
      .limit(50),
  ]);
  const thread: ThreadMessage[] = [
    ...received.map((m) => ({
      kind: "received" as const,
      id: m.id,
      at: m.at.toISOString(),
      from: senderLine(m.fromName, m.fromEmail),
      to: m.toEmails || null,
      subject: m.subject,
      text: m.text,
      sentByName: null,
      attachmentNames: Array.isArray(m.attachmentNames) ? m.attachmentNames : [],
      current: m.id === row.id,
    })),
    ...sent.map((m) => ({
      kind: "sent" as const,
      id: m.id,
      at: m.at.toISOString(),
      from: SHARED_SENDER_FROM,
      to: m.toEmail,
      subject: m.subject,
      text: m.text,
      sentByName: m.senderEmail ? displayName({ name: m.senderName, email: m.senderEmail }) : null,
      attachmentNames: [],
      current: false,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

  return {
    ...email,
    text: row.bodyText ?? "",
    attachmentNames: Array.isArray(row.attachmentNames) ? row.attachmentNames : [],
    replyToEmail: row.replyToEmail,
    toEmails: row.toEmails,
    answeredAt: row.answeredAt ? new Date(row.answeredAt).toISOString() : null,
    thread,
  };
}

/** Is this email in the person's inbox? (The read marks are only for those.) */
async function assertInInbox(db: Database, user: Pick<CurrentUser, "id" | "role">, emailId: unknown): Promise<string> {
  if (typeof emailId !== "string" || !isUuid(emailId)) throw new NotFoundError(NOT_IN_INBOX);
  const [row] = await db
    .select({ id: receivedEmails.id })
    .from(receivedEmails)
    .innerJoin(leads, eq(receivedEmails.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(receivedEmails.id, emailId), inInbox(user)))
    .limit(1);
  if (!row) throw new NotFoundError(NOT_IN_INBOX);
  return row.id;
}

/** Rule 2: opening an email marks it read for the person who opened it (and nobody else). */
export async function markInboxEmailRead(emailId: unknown): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const id = await assertInInbox(db, user, emailId);
  await db.insert(receivedEmailReads).values({ userId: user.id, receivedEmailId: id }).onConflictDoNothing();
}

/** Rule 2: "Mark unread", for the person who pressed it only. */
export async function markInboxEmailUnread(emailId: unknown): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const id = await assertInInbox(db, user, emailId);
  await db.delete(receivedEmailReads).where(and(eq(receivedEmailReads.userId, user.id), eq(receivedEmailReads.receivedEmailId, id)));
}

// --- Emails due (rule 3) ---------------------------------------------------------------

/**
 * Rule 3: the follow-up steps that send an email and are the lead's current
 * obligation (Run 2), due today (the US Eastern sales day) or overdue, soonest
 * first (so the most overdue first). Reps: their own steps.
 * Admins: everyone's, or one person's (`owner`, a user id; anything else is
 * ignored). Each opens the compose panel from the step (its template, or its
 * AI draft when one is ready: `getEmailComposeInfo`'s step), so sending it
 * completes the step as from the record.
 */
export async function listEmailsDue({ owner = null, now = clockNow() }: { owner?: unknown; now?: Date } = {}): Promise<EmailsDue> {
  const user = await requireUser();
  const db = await getDb();
  return loadEmailsDue(db, user, { owner, now });
}

export async function loadEmailsDue(
  db: Database,
  user: Pick<CurrentUser, "id" | "role">,
  { owner = null, now = clockNow() }: { owner?: unknown; now?: Date },
): Promise<EmailsDue> {
  const scope = user.role === "admin" ? "everyone" : "mine";
  let ownerFilter: { id: string; name: string } | null = null;
  if (scope === "everyone" && typeof owner === "string" && isUuid(owner)) {
    const [found] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, owner)).limit(1);
    if (found) ownerFilter = { id: found.id, name: displayName(found) ?? found.email };
  }
  // Run 2 (the shared rule, R02): each lead's current obligation (src/server/obligation.ts) when it is an email
  // to send (an email step, an invite, or a call-and-email step with a template), due before the end of the
  // Eastern sales day (late ones too). A lead whose obligation is something else (a callback first, a meeting)
  // isn't listed: Today, the lists and this tab agree on what is next.
  // Run 3 (R05-C; it governs 3.30's reading, open question 340): a lead stopped for email (paused by a
  // do-not-call phone match, or do not email) whose email step is still open is listed, blocked, with the stop
  // as the reason and no send action, so the rep sees what is owed and why it can't go. A do-not-call lead has
  // no open step (marking it cancels the follow-up), so it has no row.
  const T = obligationTask;
  // The original deadline: the obligation's, or (on a paused lead, whose obligation is the stop) its step's own.
  const dueAtSql = sql`coalesce(${obligationDueAt}, ${T.dueAt})`;
  const rows = await db
    .select({
      taskId: sql<string>`${T.id}`,
      title: sql<string>`${T.title}`,
      dueAt: sql<Date>`${dueAtSql}`.mapWith((v: unknown) => new Date(v as string)),
      ownerId: T.ownerId,
      ownerName: obligationOwners.name,
      ownerEmail: obligationOwners.email,
      trackStep: T.trackStep,
      trackKind: T.trackKind,
      trackVariant: T.trackVariant,
      kind: obligationKind,
      leadId: leads.id,
      organizationName: organizations.name,
      personName: leads.personName,
      phone: leads.phone,
      workingEmail: leads.workingEmail,
      publishedEmailCandidate: leads.publishedEmailCandidate,
      status: leads.status,
      version: leads.version,
      agreedTime: leads.agreedTime,
      mailingAddress: organizations.mailingAddress,
      emailAllowed: leads.emailAllowed,
      doNotEmail: leads.doNotEmail,
      doNotCall: leads.doNotCall,
      dncPhoneReviewOpen: summaryColumns.dncPhoneReviewOpen,
      assignedRepId: leads.assignedRepId,
      // Unit 3.26 (done rule sales-small-fixes.md 6): the "AI draft ready" chip, for the obligation's task.
      aiDraftReady: aiDraftReadySql(T.id, leads.id),
      // Unit 8.4: the agreed slot's calendar evidence (an invitation's meeting state).
      meetingSlot: slotCalendarSql,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .innerJoin(obligationTask, obligationTaskJoin)
    .leftJoin(obligationOwners, obligationOwnerJoin)
    .where(
      and(
        // An email to send, or a call-and-email step (a nurture check-in, the meeting's morning call); the step's
        // template below confirms each. A meeting or a contact stop first means nothing is listed.
        // Run 3 (R05-C): or a paused lead's open step (its obligation is the stop).
        or(
          inArray(obligationKind, ["email", "invite", "nurture_check_in", "follow_up_call"]),
          and(eq(obligationKind, "contact_stop"), eq(leads.doNotCall, false)),
        ),
        inArray(T.type, ["send_info", "follow_up"]),
        // Unit 5.5a (cadences.md 2): a step paused because the lead replied isn't owed until someone resumes it.
        sql`${T.pausedAt} is null`,
        // Before the next US Eastern midnight (unit 3.15): today's and late ones.
        sql`${dueAtSql} < ${salesDayBounds(easternDate(now)).end.toISOString()}::timestamptz`,
        // Closed for now and (unit 4.1b) Won: off the work queues (`RESTING_STATUSES`).
        notInArray(leads.status, [...RESTING_STATUSES]),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        // R06 (unit 3.30) kept stopped contacts out of this queue; R05-C lists their open email steps as blocked
        // rows instead (the reason shown, nothing to send). A do-not-call lead stays out.
        eq(leads.doNotCall, false),
        // Run 3: an invite step whose meeting is on the calendar at the agreed time isn't owed (its invite went
        // with the booking; the meetings job closes such steps, src/server/missed-invitations.ts). Nor is one whose
        // meeting at that time was cancelled since: no invite goes for that time again (src/server/meetings.ts).
        sql`not (${T.trackKind} = 'meeting' and ${T.trackStep} = 0 and exists (select 1 from meetings ed_m
          where ed_m.lead_id = ${leads.id} and ed_m.status in ('scheduled', 'cancelled') and ed_m.starts_at = ${leads.agreedTime}))`,
        scope === "mine" ? eq(T.ownerId, user.id) : ownerFilter ? eq(T.ownerId, ownerFilter.id) : undefined,
      ),
    )
    .orderBy(asc(dueAtSql), asc(T.id))
    .limit(EMAILS_DUE_LIMIT + 1);

  const items: DueItem[] = [];
  for (const r of rows.slice(0, EMAILS_DUE_LIMIT)) {
    const step = r.trackStep === null || !r.trackKind ? null : trackStep(r.trackKind as TrackKind, r.trackVariant as TrackVariant, r.trackStep);
    if (!step?.templateKey) continue;
    const canEdit = canEditLead(user, r.assignedRepId);
    const lead = {
      id: r.leadId,
      organizationName: r.organizationName,
      // A lead since given to another rep: only its name.
      personName: canEdit ? r.personName : null,
      phone: canEdit ? r.phone : null,
      workingEmail: canEdit ? r.workingEmail : null,
      publishedEmailCandidate: canEdit ? r.publishedEmailCandidate : null,
      status: r.status as LeadStatus,
      version: r.version,
      mailingAddress: canEdit ? r.mailingAddress : null,
      emailAllowed: r.emailAllowed ?? "unknown",
      doNotEmail: Boolean(r.doNotEmail),
      doNotCall: Boolean(r.doNotCall),
      outreachBlock: outreachBlock({ doNotCall: Boolean(r.doNotCall), dncPhoneReviewOpen: Boolean(r.dncPhoneReviewOpen) }),
      assignedRepId: canEdit ? r.assignedRepId : null,
      canEdit,
    };
    // Run 3 (R05): the promise, the blocker and the one valid next action, worked out the same way as the server
    // refuses a send (src/lib/sales-inbox.ts `dueBlocker`); R04: an invitation whose meeting has started.
    const promise = duePromise(r.trackKind, r.trackStep);
    const appointmentAt = promise === "invitation" && r.agreedTime ? r.agreedTime.toISOString() : null;
    const blocker = dueBlocker(lead, promise, appointmentAt, now);
    items.push({
      channel: "email",
      taskId: r.taskId,
      title: r.title,
      dueAt: r.dueAt.toISOString(),
      ownerId: r.ownerId,
      ownerName: r.ownerEmail ? displayName({ name: r.ownerName, email: r.ownerEmail }) : null,
      lead,
      blocked: blocker ? dueBlockerText(blocker, lead, promise) : emailStepBlock(lead),
      promise,
      blocker,
      action: dueAction(promise, blocker),
      appointmentAt,
      aiDraftReady: Boolean(r.aiDraftReady),
      // Unit 8.4: the meeting's state for an invitation.
      meetingSlot: promise === "invitation" ? r.meetingSlot : null,
    });
  }
  return {
    scope,
    owner: ownerFilter,
    now: now.toISOString(),
    items,
    truncated: rows.length > EMAILS_DUE_LIMIT,
    // Unit 8.4: an invitation's calendar blocker (src/lib/meeting-state.ts).
    calendar: await companyCalendarState(db),
    viewerIsAdmin: user.role === "admin",
  };
}
