/**
 * The call-outcome statuses (docs/decisions.md, "Statuses"), as stored in the
 * database. Kept free of imports so both the Drizzle schema and client
 * components can use it. "No call-back" is recorded as `do_not_call`.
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
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];
