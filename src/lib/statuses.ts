import { LEAD_STATUSES, type LeadStatus } from "./status-values";

/**
 * How each call-outcome status is shown (docs/decisions.md, "Statuses").
 * Pure data, safe to import from client components.
 *
 * `group` drives colour and the pipeline's grouping:
 * - attempt:  still trying to reach someone (warm ochre family)
 * - engaged:  a conversation is going somewhere (green/teal family)
 * - closed:   no further calls (grey; Do not call is hatched)
 */
export type StatusGroup = "attempt" | "engaged" | "closed";

export interface StatusMeta {
  id: LeadStatus;
  label: string;
  group: StatusGroup;
  /** CSS custom property holding the status colour (src/app/globals.css). */
  colorVar: `--status-${string}`;
}

export const STATUS_META: Record<LeadStatus, StatusMeta> = {
  new: { id: "new", label: "New", group: "attempt", colorVar: "--status-new" },
  no_answer: { id: "no_answer", label: "No answer", group: "attempt", colorVar: "--status-no-answer" },
  not_connected: {
    id: "not_connected",
    label: "Not connected",
    group: "attempt",
    colorVar: "--status-not-connected",
  },
  voicemail: { id: "voicemail", label: "Voicemail", group: "attempt", colorVar: "--status-voicemail" },
  interested: {
    id: "interested",
    label: "Interested",
    group: "engaged",
    colorVar: "--status-interested",
  },
  requested_more_info: {
    id: "requested_more_info",
    label: "Requested more info",
    group: "engaged",
    colorVar: "--status-more-info",
  },
  email_requested: {
    id: "email_requested",
    label: "Email requested",
    group: "engaged",
    colorVar: "--status-email",
  },
  meeting_booked: {
    id: "meeting_booked",
    label: "Meeting booked",
    group: "engaged",
    colorVar: "--status-meeting",
  },
  not_interested: {
    id: "not_interested",
    label: "Not interested",
    group: "closed",
    colorVar: "--status-not-interested",
  },
  do_not_call: { id: "do_not_call", label: "Do not call", group: "closed", colorVar: "--status-dnc" },
};

/** Pipeline order: the order a lead usually travels, left to right. */
export const PIPELINE_ORDER: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "not_connected",
  "interested",
  "requested_more_info",
  "email_requested",
  "meeting_booked",
  "not_interested",
  "do_not_call",
];

export const ALL_STATUSES: readonly LeadStatus[] = LEAD_STATUSES;

/** Statuses that need no more follow-up calls. */
export const CLOSED_STATUSES: ReadonlySet<LeadStatus> = new Set(["not_interested", "do_not_call"]);

/**
 * The Interested leads section shows these: every warm outcome, the whole
 * "engaged" group (user decision 2026-12-19, unit 1.7; it showed only
 * Interested and Meeting booked before). In pipeline order.
 */
export const INTERESTED_STATUSES: readonly LeadStatus[] = [
  "interested",
  "requested_more_info",
  "email_requested",
  "meeting_booked",
];

export function statusLabel(status: LeadStatus): string {
  return STATUS_META[status].label;
}

export function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === "string" && (LEAD_STATUSES as readonly string[]).includes(value);
}

/**
 * Reads a status from its label or id, case-insensitively ("Meeting booked",
 * "meeting_booked"). "No call-back" means Do not call. Returns null otherwise.
 */
export function parseStatus(value: string | null | undefined): LeadStatus | null {
  if (!value) return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "no_call_back" || key === "no_callback") return "do_not_call";
  if (isLeadStatus(key)) return key;
  for (const meta of Object.values(STATUS_META)) {
    if (meta.label.toLowerCase() === value.trim().toLowerCase()) return meta.id;
  }
  return null;
}

export type { LeadStatus };
