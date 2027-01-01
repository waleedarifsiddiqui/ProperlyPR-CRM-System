import { and, asc, desc, eq, gte, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { leads, meetings, organizations, users } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { meetingWhenText, type LeadMeetingsView, type MeetingOutcome, type MeetingView } from "@/lib/meetings";
import type { LeadStatus } from "@/lib/status-values";
import type { CurrentUser } from "./auth";
import { companyCalendarEmail, companyCalendarState } from "./calendar-connect";
import { canEditLead } from "./lead-access";
import { displayName } from "./lead-summary";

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

/** The record's Meetings section (newest first, at most 20). */
export async function loadLeadMeetings(
  db: Database,
  viewer: Pick<CurrentUser, "id" | "role">,
  lead: LeadForMeetings,
  { now = new Date() }: { now?: Date } = {},
): Promise<LeadMeetingsView> {
  const viewerIsAdmin = viewer.role === "admin";
  if (!isUuid(lead.id)) return { meetings: [], bookBlock: null, calendar: "not_configured", viewerIsAdmin };
  const rows = await baseQuery(db).where(eq(meetings.leadId, lead.id)).orderBy(desc(meetings.startsAt)).limit(20);
  const companyEmail = await companyCalendarEmail(db);
  const views = rows.map((r) => toView(r, viewer, now, companyEmail));
  const upcoming = views.find((m) => m.status === "scheduled" && Date.parse(m.endsAt) > now.getTime()) ?? null;
  return {
    meetings: views,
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
  { now = new Date() }: { now?: Date } = {},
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
  { dayStart, dayEnd, now = new Date() }: { dayStart: Date; dayEnd: Date; now?: Date },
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
  { now = new Date() }: { now?: Date } = {},
): Promise<MeetingView | null> {
  if (!isUuid(meetingId)) return null;
  const [row] = await baseQuery(db).where(and(eq(meetings.id, meetingId), visible)).limit(1);
  return row ? toView(row, viewer, now, await companyCalendarEmail(db)) : null;
}
