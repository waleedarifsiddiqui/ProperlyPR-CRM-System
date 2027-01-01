import { and, asc, desc, eq, gte, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { leads, meetings, organizations, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { meetingWhenText, type LeadMeetingsView, type MeetingOutcome, type MeetingView, type PendingSlotView } from "@/lib/meetings";
import { outreachBlock } from "@/lib/outreach";
import type { LeadStatus } from "@/lib/status-values";
import type { CurrentUser } from "./auth";
import { companyCalendarEmail, companyCalendarState } from "./calendar-connect";
import { canEditLead } from "./lead-access";
import { displayName, summaryColumns } from "./lead-summary";
// Unit 8.4: the meeting's state (calendar evidence, the policy deadline, the calendar's connection).
import type { CalendarConnection } from "@/lib/meeting-state";
import { inviteDeadlines } from "@/lib/follow-up";
import { slotCalendarSql } from "./meeting-state";
import { now as clockNow } from "@/lib/clock";

/**
 * Reading meetings for the screens (unit 5.6; done rule meetings.md 4): the
 * record's Meetings section, Today's "Your meetings" and the Meetings page.
 * Callers have checked the session. Visibility is the lead's, the same rule
 * as every lead list (`visibleTo` in src/server/leads.ts, passed in as
 * `visible`, because leads.ts reads the record's section from here): admins
 * every lead outside Trash, reps their own and unassigned leads. On the
 * Meetings page and Today a rep sees the meetings they booked and those of
 * leads assigned to them (since unit 3.19a every meeting is on the company
 * calendar, so the rep isn't on the invite: the CRM is where they see it,
 * company-calendar.md 1); the record shows every meeting of a lead the
 * person may see.
 */

const organizers = alias(users, "meeting_organizers");
const cancellers = alias(users, "meeting_cancellers");
/** "Booked by …" when the person who booked a company-calendar meeting has since been removed. */
const REMOVED_BOOKER_LABEL = "someone no longer in the CRM";
const outcomeBy = alias(users, "meeting_outcome_by");

const columns = {
  id: meetings.id,
  leadId: meetings.leadId,
  organizationId: organizations.id,
  organizationName: organizations.name,
  personName: leads.personName,
  mailingAddress: organizations.mailingAddress,
  phone: leads.phone,
  leadStatus: leads.status,
  assignedRepId: leads.assignedRepId,
  organizerId: meetings.organizerId,
  organizerEmail: meetings.organizerEmail,
  calendar: meetings.calendar,
  organizerName: organizers.name,
  organizerUserEmail: organizers.email,
  startsAt: meetings.startsAt,
  endsAt: meetings.endsAt,
  meetLink: meetings.meetLink,
  htmlLink: meetings.htmlLink,
  leadEmail: meetings.leadEmail,
  guests: meetings.guests,
  leadResponse: meetings.leadResponse,
  status: meetings.status,
  cancelledAt: meetings.cancelledAt,
  cancelledBy: meetings.cancelledBy,
  cancellerName: cancellers.name,
  cancellerEmail: cancellers.email,
  cancelAnsweredAt: meetings.cancelAnsweredAt,
  outcome: meetings.outcome,
  outcomeAt: meetings.outcomeAt,
  outcomeByName: outcomeBy.name,
  outcomeByEmail: outcomeBy.email,
};

function baseQuery(db: Database) {
  return db
    .select(columns)
    .from(meetings)
    .innerJoin(leads, eq(meetings.leadId, leads.id))
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(organizers, eq(meetings.organizerId, organizers.id))
    .leftJoin(cancellers, eq(meetings.cancelledById, cancellers.id))
    .leftJoin(outcomeBy, eq(meetings.outcomeById, outcomeBy.id));
}

type Row = Awaited<ReturnType<ReturnType<typeof baseQuery>["limit"]>>[number];

/**
 * `companyEmail`: the company calendar's account now (null: none connected).
 * A meeting is no longer synced when it is on a rep's own calendar (booked
 * before 3.19a) or on a company account since replaced.
 */
function toView(row: Row, viewer: Pick<CurrentUser, "id" | "role">, now: Date, companyEmail: string | null): MeetingView {
  const scheduled = row.status === "scheduled";
  const canEdit = canEditLead(viewer, row.assignedRepId);
  const noLongerSynced = row.calendar !== "company" || (companyEmail !== null && companyEmail.toLowerCase() !== row.organizerEmail.toLowerCase());
  const cancelQuestionOpen = row.status === "cancelled" && row.cancelledBy === "google" && row.cancelAnsweredAt === null;
  return {
    id: row.id,
    leadId: row.leadId,
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    personName: row.personName,
    mailingAddress: row.mailingAddress,
    phone: row.phone,
    organizerId: row.organizerId,
    organizerName:
      (row.organizerUserEmail ? displayName({ name: row.organizerName, email: row.organizerUserEmail }) : null) ??
      // The booker was removed. A rep-calendar meeting's organizer email was the rep's own address; a company
      // meeting's is the company calendar's, which would wrongly credit Hunza with the booking.
      (row.calendar === "rep" ? row.organizerEmail : REMOVED_BOOKER_LABEL),
    calendarEmail: row.organizerEmail,
    noLongerSynced,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    meetLink: row.meetLink,
    htmlLink: row.htmlLink,
    leadEmail: row.leadEmail,
    guests: row.guests,
    leadResponse: row.leadResponse,
    status: row.status,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelledBy: row.cancelledBy ?? null,
    cancelledByName:
      row.cancelledBy === "google"
        ? "Google Calendar"
        : row.cancellerEmail
          ? displayName({ name: row.cancellerName, email: row.cancellerEmail })
          : null,
    cancelQuestionOpen,
    outcome: (row.outcome ?? null) as MeetingOutcome | null,
    outcomeAt: row.outcomeAt?.toISOString() ?? null,
    outcomeByName: row.outcomeByEmail ? displayName({ name: row.outcomeByName, email: row.outcomeByEmail }) : null,
    leadStatus: row.leadStatus as LeadStatus,
    canChange: scheduled && canEdit && row.endsAt.getTime() > now.getTime(),
    canLogOutcome: scheduled && canEdit && row.startsAt.getTime() <= now.getTime(),
    canAnswer: cancelQuestionOpen && canEdit,
  };
}

export interface LeadForMeetings {
  id: string;
  assignedRepId: string | null;
  /** Do not call, or paused by a `dnc_phone` Review item (`outreachBlock`, src/lib/outreach.ts). */
  outreachBlock: "do_not_call" | "dnc_phone_review" | null;
  doNotEmail: boolean;
  emailAllowed: "yes" | "no" | "unknown";
  workingEmail: string | null;
  mailingAddress: string | null;
  phone: string | null;
}

/**
 * Why "Book a meeting" isn't offered on this lead, or null. The server checks
 * all of it again when booking (src/server/meetings.ts); this only explains.
 */
export function bookBlockFor(
  lead: LeadForMeetings,
  viewer: Pick<CurrentUser, "id" | "role">,
  upcoming: { startsAt: string } | null,
): string | null {
  if (!canEditLead(viewer, lead.assignedRepId)) return "This lead is assigned to another rep. Only they or an admin can book a meeting with it.";
  if (lead.outreachBlock === "do_not_call") return "This lead is do not call, so the CRM won't invite it to a meeting.";
  if (lead.outreachBlock === "dnc_phone_review") return "Outreach to this lead is paused (its phone matches a do-not-call lead), so the CRM won't invite it. Resolve the item on Review first.";
  if (lead.doNotEmail) return "This lead is marked do not email. The invite is an email from Google Calendar, so the CRM won't send one.";
  if (lead.emailAllowed === "no") return "This lead's “Email allowed” is No. The invite is an email from Google Calendar, so the CRM won't send one.";
  if (!lead.workingEmail?.trim()) return "Add the lead's working email first: the invite goes there.";
  if (upcoming) {
    // US Eastern first, then the lead's own time (unit 3.15, eastern-times.md 1).
    return `This lead already has a meeting on ${meetingWhenText(upcoming.startsAt, lead)}. Reschedule or cancel it instead.`;
  }
  return null;
}

// --- Pending slots (Run 3: R04, company-calendar.md 2) ---------------------------------------

const pendingRep = alias(users, "pending_rep");
const pendingAgreedBy = alias(users, "pending_agreed_by");
/** Who agreed the meeting: the person whose Meeting booked started the lead's latest Meeting booked follow-up. */
const agreedById = sql<string | null>`(select lt.started_by_id from lead_tracks lt where lt.lead_id = ${leads.id} and lt.kind = 'meeting' order by lt.created_at desc limit 1)`;
/** The open invite step's deadline (the Meeting booked track's first step), if any. */
const inviteDueAt = sql<Date | null>`(select t.due_at from tasks t join lead_tracks lt on lt.id = t.track_id
  where t.lead_id = ${leads.id} and t.status = 'open' and t.track_step = 0 and lt.kind = 'meeting' and lt.status = 'active' limit 1)`;
/**
 * An agreed meeting time with no meeting at that time: pending until its invite is sent. A meeting at the
 * agreed time that was cancelled (in Google, or in the CRM answered "keep") is not pending either: its
 * invite went out and the lead was told it is off, so the CRM must not offer to invite them again
 * (`assertNotCancelledAtAgreed` in src/server/meetings.ts refuses the send too). An agreed time already past
 * when the lead's latest Meeting booked follow-up started was left from before (a callback's), so it is no
 * meeting's time and no slot (`agreedTimeIsTracks` in src/server/follow-up.ts; a lead with no such follow-up,
 * imported in Meeting booked, say, keeps its slot).
 */
const pendingSlot = sql`(${leads.status} = 'meeting_booked' and ${leads.agreedTime} is not null
  and ${leads.agreedTime} > coalesce((select max(pt.created_at) from lead_tracks pt where pt.lead_id = ${leads.id} and pt.kind = 'meeting'), '-infinity'::timestamptz)
  and not exists (select 1 from meetings pm where pm.lead_id = ${leads.id} and pm.status in ('scheduled', 'cancelled') and pm.starts_at = ${leads.agreedTime}))`;
/** Unit 8.4: when the lead's latest Meeting booked follow-up started (its invite's 15-minute policy deadline runs from there). */
const trackStartedAt = sql<Date | null>`(select lt.created_at from lead_tracks lt where lt.lead_id = ${leads.id} and lt.kind = 'meeting' order by lt.created_at desc limit 1)`;
/** Missed invitations stay on Upcoming this long after the start, to verify or reschedule. */
const MISSED_SHOWN_MS = 14 * 24 * 60 * 60_000;

function pendingQuery(db: Database) {
  return db
    .select({
      leadId: leads.id,
      organizationName: organizations.name,
      personName: leads.personName,
      mailingAddress: organizations.mailingAddress,
      phone: leads.phone,
      agreedTime: leads.agreedTime,
      status: leads.status,
      version: leads.version,
      workingEmail: leads.workingEmail,
      publishedEmailCandidate: leads.publishedEmailCandidate,
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      dncPhoneReviewOpen: summaryColumns.dncPhoneReviewOpen,
      assignedRepId: leads.assignedRepId,
      repName: pendingRep.name,
      repEmail: pendingRep.email,
      agreedByName: pendingAgreedBy.name,
      agreedByEmail: pendingAgreedBy.email,
      inviteDueAt: inviteDueAt.mapWith((v: unknown) => (v == null ? null : new Date(v as string))),
      // Unit 8.4: the calendar's evidence for the slot, and when the Meeting booked follow-up started (the policy deadline).
      slot: slotCalendarSql,
      trackStartedAt: trackStartedAt.mapWith((v: unknown) => (v == null ? null : new Date(v as string))),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .leftJoin(pendingRep, eq(pendingRep.id, leads.assignedRepId))
    .leftJoin(pendingAgreedBy, sql`${pendingAgreedBy.id} = ${agreedById}`);
}

type PendingRow = Awaited<ReturnType<ReturnType<typeof pendingQuery>["limit"]>>[number];

/** Unit 8.4: what every pending slot of one read shares (the company calendar's connection and account). */
interface PendingContext {
  calendar: CalendarConnection;
  hostEmail: string | null;
}

async function pendingContext(db: Database): Promise<PendingContext> {
  return { calendar: await companyCalendarState(db), hostEmail: await companyCalendarEmail(db) };
}

function toPending(row: PendingRow, viewer: Pick<CurrentUser, "id" | "role">, now: Date, context: PendingContext): PendingSlotView {
  const canEdit = canEditLead(viewer, row.assignedRepId);
  return {
    // Unit 8.4: the meeting's state and its deadlines, blockers and host (src/lib/meeting-state.ts).
    slot: row.slot === "uncertain" ? "uncertain" : "none",
    policyDueAt: row.trackStartedAt && row.agreedTime ? inviteDeadlines(row.agreedTime, row.trackStartedAt).policy.toISOString() : null,
    calendar: context.calendar,
    hostEmail: context.hostEmail,
    viewerIsAdmin: viewer.role === "admin",
    started: row.agreedTime!.getTime() <= now.getTime(),
    leadId: row.leadId,
    organizationName: row.organizationName,
    personName: canEdit ? row.personName : null,
    // Another rep's lead: only its name (as Emails due); the lead's own time then reads "unknown".
    mailingAddress: canEdit ? row.mailingAddress : null,
    phone: canEdit ? row.phone : null,
    startsAt: row.agreedTime!.toISOString(),
    inviteDueAt: row.inviteDueAt?.toISOString() ?? null,
    agreedByName: row.agreedByEmail ? displayName({ name: row.agreedByName, email: row.agreedByEmail }) : null,
    ownerName: row.repEmail ? displayName({ name: row.repName, email: row.repEmail }) : null,
    lead: {
      id: row.leadId,
      organizationName: row.organizationName,
      status: row.status as LeadStatus,
      version: row.version,
      // Another rep's lead: only its name (as Emails due).
      workingEmail: canEdit ? row.workingEmail : null,
      publishedEmailCandidate: canEdit ? row.publishedEmailCandidate : null,
      phone: canEdit ? row.phone : null,
      mailingAddress: canEdit ? row.mailingAddress : null,
      doNotCall: Boolean(row.doNotCall),
      doNotEmail: Boolean(row.doNotEmail),
      emailAllowed: (row.emailAllowed ?? "unknown") as "yes" | "no" | "unknown",
      outreachBlock: outreachBlock({ doNotCall: Boolean(row.doNotCall), dncPhoneReviewOpen: Boolean(row.dncPhoneReviewOpen) }),
      canEdit,
    },
  };
}

/** The lead's pending slot (the record's Meetings section), any age, or null. */
async function leadPendingSlot(db: Database, viewer: Pick<CurrentUser, "id" | "role">, leadId: string, now: Date): Promise<PendingSlotView | null> {
  // A lead in Trash has no pending slot (nothing can be sent to it), as on the Meetings page.
  const [row] = await pendingQuery(db)
    .where(and(eq(leads.id, leadId), pendingSlot, isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  return row ? toPending(row, viewer, now, await pendingContext(db)) : null;
}

/**
 * The Meetings page's pending slots (R04-C: the rep's view and Everyone):
 * agreed times still waiting for their invite, soonest first, and those whose
 * start passed without one in the last two weeks (missed invitations, first).
 * Reps: their leads' and the ones they agreed; admins: everyone's, or the
 * ones one person agreed (`organizer`).
 */
export async function queryPendingSlots(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  visible: SQL,
  { organizer = null, now = clockNow() }: { organizer?: string | null; now?: Date } = {},
): Promise<PendingSlotView[]> {
  const conditions: (SQL | undefined)[] = [
    visible,
    pendingSlot,
    isNull(leads.deletedAt),
    isNull(organizations.deletedAt),
    gte(leads.agreedTime, new Date(now.getTime() - MISSED_SHOWN_MS)),
  ];
  if (viewer.role !== "admin") conditions.push(or(eq(leads.assignedRepId, viewer.id), sql`${agreedById} = ${viewer.id}`));
  else if (organizer && isUuid(organizer)) conditions.push(sql`${agreedById} = ${organizer}`);
  const rows = await pendingQuery(db)
    .where(and(...conditions))
    .orderBy(asc(leads.agreedTime))
    .limit(MEETINGS_LIMIT);
  const context = await pendingContext(db);
  return rows.map((r) => toPending(r, viewer, now, context));
}

/** The record's Meetings section (newest first, at most 20). */
export async function loadLeadMeetings(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  lead: LeadForMeetings,
  { now = clockNow() }: { now?: Date } = {},
): Promise<LeadMeetingsView> {
  const viewerIsAdmin = viewer.role === "admin";
  if (!isUuid(lead.id)) return { meetings: [], bookBlock: null, calendar: "not_configured", viewerIsAdmin };
  const rows = await baseQuery(db).where(eq(meetings.leadId, lead.id)).orderBy(desc(meetings.startsAt)).limit(20);
  const companyEmail = await companyCalendarEmail(db);
  const views = rows.map((r) => toView(r, viewer, now, companyEmail));
  const upcoming = views.find((m) => m.status === "scheduled" && Date.parse(m.endsAt) > now.getTime()) ?? null;
  return {
    meetings: views,
    pending: await leadPendingSlot(db, viewer, lead.id, now),
    bookBlock: bookBlockFor(lead, viewer, upcoming),
    // Company-calendar.md 1: booking needs the company calendar, not the viewer's own.
    calendar: await companyCalendarState(db),
    viewerIsAdmin,
  };
}

/**
 * "Mine" on Today and (for reps) the Meetings page: meetings the person booked,
 * and meetings of leads assigned to them (booked by an admin, say), so the
 * lead's rep always knows and is asked about a cancellation (company-calendar.md 1 and 3).
 */
function mineOrMyLeads(viewer: Pick<CurrentUser, "id">): SQL {
  return or(eq(meetings.organizerId, viewer.id), eq(leads.assignedRepId, viewer.id)) as SQL;
}

export type MeetingsTab = "upcoming" | "past";

export interface MeetingsQuery {
  tab: MeetingsTab;
  /** Admins: one organizer's meetings (a user id), or everyone's (null). Ignored for reps. */
  organizer: string | null;
}

export const MEETINGS_LIMIT = 200;

/**
 * The Meetings page (rule 4): upcoming (not yet ended, soonest first; a
 * cancellation read from Google that nobody has answered stays here until it
 * is) or past (ended or cancelled, newest first). Reps: the meetings they
 * booked and those of leads assigned to them; admins: everyone's, or the
 * meetings one person booked.
 */
export async function queryMeetings(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  visible: SQL,
  query: MeetingsQuery,
  { now = clockNow() }: { now?: Date } = {},
): Promise<MeetingView[]> {
  const conditions: (SQL | undefined)[] = [visible];
  if (viewer.role !== "admin") conditions.push(mineOrMyLeads(viewer));
  else if (query.organizer && isUuid(query.organizer)) conditions.push(eq(meetings.organizerId, query.organizer));
  const openQuestion = and(eq(meetings.status, "cancelled"), eq(meetings.cancelledBy, "google"), isNull(meetings.cancelAnsweredAt));
  if (query.tab === "upcoming") {
    conditions.push(or(and(eq(meetings.status, "scheduled"), gte(meetings.endsAt, now)), openQuestion));
    const rows = await baseQuery(db)
      .where(and(...conditions))
      .orderBy(sql`case when ${meetings.status} = 'cancelled' then 0 else 1 end`, asc(meetings.startsAt))
      .limit(MEETINGS_LIMIT);
    const companyEmail = await companyCalendarEmail(db);
    return rows.map((r) => toView(r, viewer, now, companyEmail));
  }
  conditions.push(
    or(
      and(eq(meetings.status, "scheduled"), lt(meetings.endsAt, now)),
      and(eq(meetings.status, "cancelled"), or(eq(meetings.cancelledBy, "crm"), isNotNull(meetings.cancelAnsweredAt))),
    ),
  );
  const rows = await baseQuery(db)
    .where(and(...conditions))
    .orderBy(desc(meetings.startsAt))
    .limit(MEETINGS_LIMIT);
  const companyEmail = await companyCalendarEmail(db);
  return rows.map((r) => toView(r, viewer, now, companyEmail));
}

/**
 * Today's "Your meetings" (rule 4): the meetings the person booked, or of
 * leads assigned to them, that start during the US Eastern day [dayStart,
 * dayEnd), cancelled ones included (marked), plus any of those cancelled in
 * Google Calendar that still need an answer.
 */
export async function queryTodayMeetings(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  visible: SQL,
  { dayStart, dayEnd, now = clockNow() }: { dayStart: Date; dayEnd: Date; now?: Date },
): Promise<MeetingView[]> {
  const rows = await baseQuery(db)
    .where(
      and(
        visible,
        mineOrMyLeads(viewer),
        or(
          and(gte(meetings.startsAt, dayStart), lt(meetings.startsAt, dayEnd)),
          and(eq(meetings.status, "cancelled"), eq(meetings.cancelledBy, "google"), isNull(meetings.cancelAnsweredAt)),
        ),
      ),
    )
    .orderBy(asc(meetings.startsAt))
    .limit(50);
  const companyEmail = await companyCalendarEmail(db);
  return rows.map((r) => toView(r, viewer, now, companyEmail));
}

/** One meeting by id, if the viewer may see its lead. */
export async function queryMeeting(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  visible: SQL,
  meetingId: string,
  { now = clockNow() }: { now?: Date } = {},
): Promise<MeetingView | null> {
  if (!isUuid(meetingId)) return null;
  const [row] = await baseQuery(db).where(and(eq(meetings.id, meetingId), visible)).limit(1);
  return row ? toView(row, viewer, now, await companyCalendarEmail(db)) : null;
}
