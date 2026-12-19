import { isUuid } from "./lead-query";

/**
 * The Calls section (unit 2.3): the list's filters as they live in the URL
 * (?q=&rep=&from=&to=&disposition=&match=&page=), and the shapes the server
 * sends to the browser for the list and for a lead's Calls panel. Pure and
 * safe in the browser; the queries are in src/server/calls.ts.
 */

export const CALLS_PAGE_SIZE = 50;

/** How a call stands against the organizations in the CRM. */
export const CALL_MATCHES = ["matched", "unmatched", "multiple", "wrong_number", "pending"] as const;
export type CallMatch = (typeof CALL_MATCHES)[number];

export const CALL_MATCH_LABELS: Record<CallMatch, string> = {
  matched: "On an organization",
  unmatched: "Matched no organization",
  multiple: "Matches several organizations",
  wrong_number: "Wrong number",
  pending: "Waiting for JustCall's call details",
};

/** The Rep filter's value for calls whose JustCall agent isn't a CRM user. */
export const UNKNOWN_AGENT = "unknown";
/** The Disposition filter's value for calls with no disposition set. */
export const NO_DISPOSITION = "(none)";

export interface CallQuery {
  q: string;
  /** Agent user ids, or UNKNOWN_AGENT. */
  reps: string[];
  /** Eastern calendar dates, YYYY-MM-DD, inclusive. */
  from: string | null;
  to: string | null;
  /** Dispositions as JustCall writes them (compared ignoring case), or NO_DISPOSITION. */
  dispositions: string[];
  matches: CallMatch[];
  page: number;
}

export const EMPTY_CALL_QUERY: CallQuery = { q: "", reps: [], from: null, to: null, dispositions: [], matches: [], page: 1 };

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;

function getAll(source: ParamSource, key: string): string[] {
  if (source instanceof URLSearchParams) return source.getAll(key);
  const value = source[key];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** A real calendar date written YYYY-MM-DD, or null. */
export function parseDateParam(value: string | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return y >= 2000 && y <= 2100 ? value : null;
}

export function parseCallQuery(source: ParamSource): CallQuery {
  const q = (getAll(source, "q")[0] ?? "").trim().slice(0, 100);
  const reps = [
    ...new Set(
      getAll(source, "rep")
        .flatMap((v) => v.split(","))
        .map((v) => v.trim().toLowerCase())
        .filter((r) => r === UNKNOWN_AGENT || isUuid(r)),
    ),
  ].slice(0, 20);
  let from = parseDateParam(getAll(source, "from")[0]);
  let to = parseDateParam(getAll(source, "to")[0]);
  if (from && to && from > to) [from, to] = [to, from];
  // Dispositions are free text and may hold commas: one parameter each.
  const dispositions = [
    ...new Set(
      getAll(source, "disposition")
        .map((v) => v.trim().slice(0, 120))
        .filter(Boolean),
    ),
  ].slice(0, 20);
  const matches = [
    ...new Set(
      getAll(source, "match")
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter((v): v is CallMatch => (CALL_MATCHES as readonly string[]).includes(v)),
    ),
  ];
  const pageNumber = Number.parseInt(getAll(source, "page")[0] ?? "1", 10);
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10_000) : 1;
  return { q, reps, from, to, dispositions, matches, page };
}

/** The URL form of a query; empty filters are left out. */
export function callQueryToParams(query: Partial<CallQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.reps?.length) params.set("rep", query.reps.join(","));
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  for (const disposition of query.dispositions ?? []) params.append("disposition", disposition);
  if (query.matches?.length) params.set("match", query.matches.join(","));
  if (query.page && query.page > 1) params.set("page", String(query.page));
  return params;
}

export function hasCallFilters(query: CallQuery): boolean {
  return Boolean(query.q || query.reps.length || query.from || query.to || query.dispositions.length || query.matches.length);
}

// --- What the server sends --------------------------------------------------------

/**
 * A call's organization as this person may see it: the organization (their
 * own or an unassigned lead, or any for admins), "another rep's" with no name
 * or id (a rep's own call to another rep's lead), or none (no single match).
 */
export type CallOrganization =
  | {
      state: "visible";
      organizationId: string;
      organizationName: string;
      leadId: string;
      personName: string | null;
      doNotCall: boolean;
      /** The organization is in Trash (only shown to those who could see it). */
      inTrash: boolean;
    }
  | { state: "other_rep" }
  | { state: "none" };

/** One row of the Calls list. */
export interface CallRow {
  id: string;
  /** ISO instant, or null until JustCall's call-completed event arrives. */
  startedAt: string | null;
  direction: "incoming" | "outgoing" | null;
  /** The number called or calling (ten digits, or as JustCall sent it). */
  phone: string | null;
  /** The CRM user's name, or JustCall's agent email/name for someone who isn't one. */
  agent: string | null;
  agentIsUser: boolean;
  durationSeconds: number | null;
  disposition: string | null;
  match: CallMatch;
  /** Unresolved Review item this person may sort out: link to Review. */
  reviewReason: "unmatched_call" | "multi_match_call" | null;
  organization: CallOrganization;
  hasRecording: boolean;
  hasTranscript: boolean;
  hasAiNotes: boolean;
}

export interface CallPage {
  rows: CallRow[];
  total: number;
  page: number;
  pageSize: number;
}

/** One call on a lead's Calls panel (the organization record and the slide-over). */
export interface LeadCall {
  id: string;
  startedAt: string | null;
  direction: "incoming" | "outgoing" | null;
  agent: string | null;
  agentIsUser: boolean;
  durationSeconds: number | null;
  disposition: string | null;
  notes: string | null;
  /** JustCall's recording URL, http(s) only; a plain link, never fetched by the CRM. */
  recordingUrl: string | null;
  ai: {
    summary: string | null;
    sentiment: string | null;
    score: number | null;
    moments: string[];
    tags: string[];
    actionItems: string[];
    /** ISO instant of the report. */
    at: string | null;
  } | null;
  transcript: { speaker: number | null; text: string; start: number | null }[] | null;
}

export interface LeadCalls {
  leadId: string;
  doNotCall: boolean;
  calls: LeadCall[];
  /** True when the lead has more calls than the panel lists (newest first). */
  more: boolean;
}

/** "Speaker 1", "Speaker 2" for JustCall's speaker ids 0, 1 (which one is the rep isn't said). */
export function speakerLabel(speaker: number | null): string {
  return speaker === null ? "Speaker" : `Speaker ${speaker + 1}`;
}

/** "0:07", "12:45", "1:02:03": a moment in the call. */
export function formatCallOffset(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}
