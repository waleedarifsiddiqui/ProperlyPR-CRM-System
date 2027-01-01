import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leads, meetings, organizations, type AiDraftSources } from "@/db/schema";
import { isMissedMeetingDraftKey, MEETING_LINK_DRAFT_KEY, usableMeetLink, type MeetingDraftKey } from "@/lib/ai-draft";
import { formatAgreedForEmail } from "@/lib/email-templates";
import { leadZone } from "@/lib/lead-zone";
import type { Tx } from "./leads";

/**
 * The meeting a meeting email is about (unit 3.13; done rule
 * `docs/done/ai-meeting-drafts.md` 1: "plus the meeting's date, time and Meet
 * link (and, for the missed-meeting ones, that it was missed)"), read for the
 * AI draft (src/server/ai-draft-follow-up.ts) and for the template's
 * `{meeting_link}` (src/server/step-email.ts).
 *
 * **The time** is the lead's agreed time (`leads.agreed_time`: Meeting booked,
 * Book a meeting, Prepare invite, a reschedule and Google Calendar's moves all
 * keep it on the meeting's start), taken as this meeting's only when it can
 * be:
 * - the Meeting booked follow-up's emails: a time still ahead when that
 *   follow-up started (the rule `agreedTimeIsTracks` in
 *   src/server/follow-up.ts applies everywhere else; a time already past then
 *   was left from something else);
 * - the Missed meeting follow-up's emails: a time that had come by the time the
 *   miss was logged, or one a meeting on the calendar (scheduled or cancelled)
 *   was booked at (a cancellation answered with Missed meeting before the
 *   start). A lead can be Missed meeting with no `meetings` row at all (the
 *   meeting was agreed on a call and logged by hand): its agreed time still
 *   counts by the first test.
 * Otherwise the time is "not known", and the prompt says not to state one.
 *
 * **The link** is the Google Meet link of the scheduled meeting on the calendar
 * at that time (`meetings.meet_link`, as `meetingAtAgreedTime` finds the row),
 * for the morning-of email only. A cancelled meeting's link is never used.
 */

type Reader = Database | Tx;

export interface MeetingFacts {
  /** The meeting's start, or null when no time for it is known. */
  at: Date | null;
  /** The time as the email says it, in the lead's zone (Eastern when unknown): "Tuesday, January 5 at 2:30 PM CT". */
  when: string | null;
  /** The Google Meet link (the morning-of email only), or null. */
  link: string | null;
  /** The Missed meeting follow-up's emails. */
  missed: boolean;
}

/** The Meet link of the scheduled meeting at this lead's time `at`, or null (none on the calendar, or no usable link). */
export async function meetLinkAt(reader: Reader, leadId: string, at: Date | null): Promise<string | null> {
  if (!at) return null;
  const [row] = await reader
    .select({ link: meetings.meetLink })
    .from(meetings)
    .where(and(eq(meetings.leadId, leadId), eq(meetings.status, "scheduled"), eq(meetings.startsAt, at), isNotNull(meetings.meetLink)))
    .orderBy(desc(meetings.updatedAt))
    .limit(1);
  return usableMeetLink(row?.link);
}

/** Whether a meeting (scheduled or cancelled) of this lead was booked at `at`. */
async function meetingBookedAt(reader: Reader, leadId: string, at: Date): Promise<boolean> {
  const [row] = await reader
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(eq(meetings.leadId, leadId), inArray(meetings.status, ["scheduled", "cancelled"]), eq(meetings.startsAt, at)))
    .limit(1);
  return Boolean(row);
}

/** The meeting's facts for one of the four meeting emails on this lead, whose follow-up started at `trackStartedAt`. */
export async function loadMeetingFacts(
  reader: Reader,
  step: { leadId: string; key: MeetingDraftKey; trackStartedAt: Date },
): Promise<MeetingFacts> {
  const missed = isMissedMeetingDraftKey(step.key);
  const [lead] = await reader
    .select({ agreedTime: leads.agreedTime, phone: leads.phone, mailingAddress: organizations.mailingAddress })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, step.leadId))
    .limit(1);
  let at = lead?.agreedTime ?? null;
  if (at) {
    const aheadAtStart = at.getTime() > step.trackStartedAt.getTime();
    if (!missed && !aheadAtStart) at = null;
    else if (missed && aheadAtStart && !(await meetingBookedAt(reader, step.leadId, at))) at = null;
  }
  const link = step.key === MEETING_LINK_DRAFT_KEY ? await meetLinkAt(reader, step.leadId, at) : null;
  const when = at && lead ? formatAgreedForEmail(at, leadZone({ mailingAddress: lead.mailingAddress, phone: lead.phone })) : null;
  return { at, when, link, missed };
}

/** What a draft's `sources` keep of the meeting. */
export function meetingSource(facts: MeetingFacts): NonNullable<AiDraftSources["meeting"]> {
  return { at: facts.at?.toISOString() ?? null, link: facts.link, missed: facts.missed };
}

/** Whether the meeting moved, or got (or lost) its link, since the draft was written. */
export function meetingChanged(previous: AiDraftSources["meeting"] | undefined, facts: MeetingFacts): boolean {
  const before = previous?.at ? Date.parse(previous.at) : null;
  const now = facts.at?.getTime() ?? null;
  return before !== now || (previous?.link ?? null) !== facts.link;
}
