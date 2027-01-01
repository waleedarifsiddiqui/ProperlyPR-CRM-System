import type { CallOutcome } from "./call-outcome";
import type { ScriptSheetSummary } from "./call-scripts";
import type { CallCoaching } from "./call-scoring";
import { isUuid } from "./lead-query";
import type { OutreachBlock } from "./outreach";

/**
 * The Calls section (unit 2.3): the list's filters as they live in the URL
 * (?q=&rep=&from=&to=&disposition=&match=&missed=1&page=), and the shapes the server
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

// --- Missed calls (unit 2.3b) -----------------------------------------------------

/**
 * JustCall's `call_info.type` values that mean nobody at ProperlyPR spoke to
 * an incoming caller, compared lower case with letters only. From JustCall's
 * call object (https://developer.justcall.io/reference/call_get_v21, "a
 * further breakdown of direction"; incoming: Answered, Missed, Voicemail,
 * Abandoned before ringing, Busy, Failed, Blocked, Unanswered, In Progress,
 * Restricted). A caller who left a voicemail counts as missed: nobody picked
 * up. Answered and In Progress are not missed; an unknown type isn't either,
 * unless JustCall gives a missed-call reason.
 */
export const MISSED_CALL_TYPES = [
  "missed",
  "voicemail",
  "unanswered",
  "abandoned before ringing",
  "abandoned",
  "busy",
  "failed",
  "blocked",
  "restricted",
] as const;

const typeKey = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/[^a-z]/g, "");
const MISSED_KEYS = new Set<string>(MISSED_CALL_TYPES.map(typeKey));

/**
 * An incoming call nobody answered (decisions.md, "Missed inbound calls"):
 * one of `MISSED_CALL_TYPES`, or any incoming call JustCall gives a
 * `missed_call_reason` for. Outgoing calls are never "missed" here: a call
 * the rep made that nobody picked up keeps unit 2.1's handling.
 */
export function isMissedIncomingCall(
  direction: string | null | undefined,
  type: string | null | undefined,
  missedReason: string | null | undefined,
): boolean {
  if (direction !== "incoming") return false;
  return MISSED_KEYS.has(typeKey(type)) || Boolean(missedReason?.trim());
}

/** JustCall's missed-call reasons (same call object docs) → a short label for the chip. */
const REASON_LABELS: Record<string, string> = {
  callarrivedafteryourworkinghours: "After hours",
  callwasnotpickedbyanyagent: "Not picked up",
  callneverranganyoftheavailableagents: "No agent available",
};

const TYPE_LABELS: Record<string, string> = {
  voicemail: "Voicemail left",
  unanswered: "Not answered",
  abandonedbeforeringing: "Hung up before it rang",
  abandoned: "Hung up",
  busy: "Busy",
  failed: "Failed",
  blocked: "Blocked",
  restricted: "Restricted",
};

/**
 * Why a missed call was missed, short: "After hours", "Not picked up",
 * "Voicemail left". A voicemail is always "Voicemail left" (JustCall's
 * voicemail sample also carries the reason "Call was not picked by any
 * agent", which would hide that a message is waiting); otherwise JustCall's
 * reason first, then its call type; JustCall's own wording (up to 40
 * characters) for a reason this doesn't know; null when neither says anything
 * more than "missed".
 */
export function missedCallLabel(type: string | null | undefined, missedReason: string | null | undefined): string | null {
  if (typeKey(type) === "voicemail") return TYPE_LABELS.voicemail;
  const reason = missedReason?.trim();
  if (reason) {
    const known = REASON_LABELS[typeKey(reason)];
    if (known) return known;
    return reason.length <= 40 ? reason : `${reason.slice(0, 39)}…`;
  }
  return TYPE_LABELS[typeKey(type)] ?? null;
}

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
  /** Only incoming calls nobody answered (unit 2.3b, `?missed=1`). */
  missed: boolean;
  /**
   * Unit 4.2 (the Overview's links, reporting.md 6): only outgoing calls
   * (`?direction=outgoing`), the calls Sales Analytics and the Overview count
   * as "calls made". Optional so older callers still type-check; missing means off.
   */
  outgoing?: boolean;
  /**
   * Unit 4.2: only outgoing calls that connected (`?connected=1`), as Sales
   * Analytics defines connected (`isConnectedCall` in src/lib/analytics.ts).
   * Optional; missing means off.
   */
  connected?: boolean;
  page: number;
}

export const EMPTY_CALL_QUERY: CallQuery = {
  q: "",
  reps: [],
  from: null,
  to: null,
  dispositions: [],
  matches: [],
  missed: false,
  outgoing: false,
  connected: false,
  page: 1,
};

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
  const missed = ["1", "true", "yes"].includes((getAll(source, "missed")[0] ?? "").trim().toLowerCase());
  const outgoing = (getAll(source, "direction")[0] ?? "").trim().toLowerCase() === "outgoing";
  const connected = ["1", "true", "yes"].includes((getAll(source, "connected")[0] ?? "").trim().toLowerCase());
  const pageNumber = Number.parseInt(getAll(source, "page")[0] ?? "1", 10);
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10_000) : 1;
  return { q, reps, from, to, dispositions, matches, missed, outgoing, connected, page };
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
  if (query.missed) params.set("missed", "1");
  if (query.outgoing) params.set("direction", "outgoing");
  if (query.connected) params.set("connected", "1");
  if (query.page && query.page > 1) params.set("page", String(query.page));
  return params;
}

export function hasCallFilters(query: CallQuery): boolean {
  return Boolean(
    query.q ||
      query.reps.length ||
      query.from ||
      query.to ||
      query.dispositions.length ||
      query.matches.length ||
      query.missed ||
      query.outgoing ||
      query.connected,
  );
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
      /**
       * Unit 3.26 (done rule sales-small-fixes.md 5): the lead's own phone and
       * why the CRM won't call it (do not call, or paused), for the row's Call
       * icon (hidden without a phone, with a block, or in Trash).
       */
      phone?: string | null;
      outreachBlock?: OutreachBlock | null;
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
  /**
   * An incoming call nobody answered (unit 2.3b): `{ label }` with why
   * ("After hours"; null when JustCall didn't say), or null for any other call.
   */
  missed: { label: string | null } | null;
  /** Unresolved Review item this person may sort out: link to Review. */
  reviewReason: "unmatched_call" | "multi_match_call" | null;
  organization: CallOrganization;
  hasRecording: boolean;
  hasTranscript: boolean;
  hasAiNotes: boolean;
  /** Unit 3.11: the call's script tick sheet, as "asked of total" questions; null when none was ticked. */
  script: { asked: number; total: number } | null;
  /**
   * Unit 4.6: the call's coaching score in short, only for the call's rep and admins and only once it is
   * done (`asked` of `total` script questions, the rep's talk share 0-1); null otherwise.
   */
  coaching: { asked: number; total: number; talkShare: number | null } | null;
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
  /** An incoming call nobody answered (unit 2.3b), with why; null otherwise. */
  missed: { label: string | null } | null;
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
  /**
   * Unit 3.25: the call's outcome (JustCall's disposition, or one a person logged after it,
   * src/lib/call-outcome.ts `assignCallOutcomes`), or null when none was logged.
   */
  outcome: CallOutcome | null;
  /** Unit 3.25: a call that asks for an outcome (`callAsksOutcome`): without one it shows "No outcome". */
  outcomeAsked: boolean;
  /**
   * Unit 3.25: the call offers "Log outcome": the lead's newest call that asks for an outcome, with none yet
   * (an outcome logged now counts for it; see `assignCallOutcomes`).
   */
  outcomeLoggable: boolean;
  /**
   * Unit 3.10 (done rule several-contacts.md 3): the contact the call was with ("Jane Doe (Owner)"), shown
   * when the lead has several contacts; null otherwise, or when no contact has the call's number.
   */
  contactName?: string | null;
  /** Unit 3.11: the rep's call-script tick sheet attached to this call (the questions as shown, ticked or not), or null. */
  script: ScriptSheetSummary | null;
  /**
   * Unit 4.6 (docs/done/call-scoring.md rule 2): the call's Coaching block, for the call's rep and admins only;
   * null for anyone else, and for a call with no transcript (nothing is scored then).
   */
  coaching: CallCoaching | null;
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
