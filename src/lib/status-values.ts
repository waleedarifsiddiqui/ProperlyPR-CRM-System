/**
 * The call-outcome statuses (docs/decisions.md, "Statuses"), as stored in the
 * database. Kept free of imports so both the Drizzle schema and client
 * components can use it. "No call-back" is recorded as `do_not_call`.
 *
 * Unit 3.7a-1 (done rule follow-up.md 8, migration `0028`) adds Callback
 * requested (with the agreed time, `leads.agreedTime`), Missed meeting,
 * Nurture and Closed for now. New values go at the end: Postgres adds enum
 * values after the existing ones, and the order here is the enum's.
 *
 * Unit 4.1b (done rules reporting.md 2 and 3, migration `0047`) adds Won: the
 * deal is won, and the lead's deal value is the amount won.
 */
export const LEAD_STATUSES = [
  "new",
  "meeting_booked",
  "interested",
  "requested_more_info",
  "email_requested",
  "not_interested",
  "no_answer",
  "not_connected",
  "voicemail",
  "do_not_call",
  "callback_requested",
  "missed_meeting",
  "nurture",
  "closed_for_now",
  "won",
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];
