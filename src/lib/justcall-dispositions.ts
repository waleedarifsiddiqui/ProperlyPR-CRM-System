import type { LeadStatus } from "./status-values";

/**
 * JustCall dispositions → CRM statuses (unit 2.1; the team's real list, unit
 * 2.3b).
 *
 * When a rep sets a disposition on a call in JustCall, the webhook
 * (src/server/justcall.ts) looks it up here. A listed disposition with a
 * status moves the lead to that status; one listed as "note only", and any
 * disposition that isn't listed, changes no status and is only written on the
 * lead's timeline.
 *
 * JustCall names a disposition by its list: "ProperlyPR Sales: No Answer",
 * "Pipedrive: Call". The list name (everything up to the first colon) is
 * dropped before matching, and spelling, capitals, spaces and punctuation
 * don't matter: both sides are compared in normalised form (lower case,
 * letters and digits only), so "ProperlyPR Sales: No Answer", "no answer" and
 * "NO-ANSWER" are the same entry.
 *
 * THE TEAM'S LIST lives in JustCall → Settings → Call Dispositions, list
 * "ProperlyPR Sales". Renaming or adding a code there needs a line here (in
 * code; there is no admin screen). The mapping was decided by the user on
 * 2026-12-19 (docs/decisions.md, "JustCall").
 *
 * ALIASES are the placeholder names from unit 2.1, kept so a code renamed to
 * a plain wording ("Interested", "Meeting booked", "Do not call") still lands.
 * A normalised text must not be listed twice with different outcomes (a unit
 * test checks).
 *
 * Do not call is sticky: a disposition that sets Do not call sets the lead's
 * do-not-call flag, and nothing from JustCall can ever clear the flag
 * (src/server/leads.ts, `applyLeadChangeInTx`).
 */

export interface DispositionRule {
  /** The status it sets, or null: no status change, a timeline note only. */
  status: LeadStatus | null;
  /**
   * The rep says the number is wrong ("Wrong / Bad Number"): besides the
   * status, the lead gets a "wrong number" Review item so someone fixes or
   * removes the phone.
   */
  wrongNumber: boolean;
}

interface ListedDisposition extends DispositionRule {
  /** As written in JustCall (without the list name) or as the alias reads. */
  text: string;
  /** `team`: the "ProperlyPR Sales" list (and "Pipedrive: Call"); `alias`: an older or plain wording. */
  kind: "team" | "alias";
}

const rule = (status: LeadStatus | null, wrongNumber = false): DispositionRule => ({ status, wrongNumber });

/** The team's JustCall codes, verbatim from decisions.md (2026-12-19; Callback Requested changed by unit 3.7a-1). */
const TEAM: readonly [string, DispositionRule][] = [
  ["No Answer", rule("no_answer")],
  ["Voicemail Left", rule("voicemail")],
  // Unit 3.7a-1 (done rule follow-up.md 8): its own status now, which starts the callback follow-up;
  // it was Requested more info (decisions.md, 2026-12-19).
  ["Callback Requested", rule("callback_requested")],
  // Unit 3.18 (done rule requested-more-info.md 1): everything that landed on Requested more info lands on Email requested.
  ["Connected - Follow-Up", rule("email_requested")],
  ["Interested / Qualified", rule("interested")],
  ["Appointment Booked", rule("meeting_booked")],
  ["Not Interested", rule("not_interested")],
  ["Wrong / Bad Number", rule("not_connected", true)],
  ["DNC Request", rule("do_not_call")],
  ["Disqualified", rule("not_interested")],
  ["Email Requested", rule("email_requested")],
  // "Pipedrive: Call" (the Pipedrive list's only code): no status change, a timeline note only.
  ["Call", rule(null)],
];

/** Other wordings that still land (unit 2.1's placeholder table, minus nothing that conflicts). */
const ALIASES: readonly [string, DispositionRule][] = [
  ["Interested", rule("interested")],
  ["Meeting booked", rule("meeting_booked")],
  ["Meeting scheduled", rule("meeting_booked")],
  ["Appointment set", rule("meeting_booked")],
  ["Demo booked", rule("meeting_booked")],
  // Unit 3.18: Requested more info is retired; these wordings mean Email requested.
  ["Requested more info", rule("email_requested")],
  ["Send info", rule("email_requested")],
  ["More info", rule("email_requested")],
  ["Email", rule("email_requested")],
  ["Send email", rule("email_requested")],
  ["No interest", rule("not_interested")],
  ["Declined", rule("not_interested")],
  ["Unanswered", rule("no_answer")],
  ["Missed", rule("no_answer")],
  ["Voicemail", rule("voicemail")],
  ["Left voicemail", rule("voicemail")],
  ["Left VM", rule("voicemail")],
  ["VM", rule("voicemail")],
  ["Busy", rule("not_connected")],
  ["Not connected", rule("not_connected")],
  ["Failed", rule("not_connected")],
  ["Disconnected", rule("not_connected")],
  // A wrong number by any name is the team's "Wrong / Bad Number": Review item too.
  ["Wrong number", rule("not_connected", true)],
  ["Bad number", rule("not_connected", true)],
  ["Invalid number", rule("not_connected", true)],
  ["Do not call", rule("do_not_call")],
  ["DNC", rule("do_not_call")],
  ["Don't call", rule("do_not_call")],
  ["Remove", rule("do_not_call")],
  ["Do not contact", rule("do_not_call")],
];

/**
 * The code without its JustCall list name, in normalised form (lower case,
 * letters and digits only): "ProperlyPR Sales: Don't-Call!" → "dontcall".
 * The list name is everything up to the first colon, dropped only when
 * something follows it.
 */
export function normalizeDisposition(text: string | null | undefined): string {
  const raw = text ?? "";
  const colon = raw.indexOf(":");
  const code = colon >= 0 && raw.slice(colon + 1).trim() ? raw.slice(colon + 1) : raw;
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Every listed disposition with what it does, team codes first (for tests and docs). */
export function listedDispositions(): ListedDisposition[] {
  return [
    ...TEAM.map(([text, r]) => ({ text, kind: "team" as const, ...r })),
    ...ALIASES.map(([text, r]) => ({ text, kind: "alias" as const, ...r })),
  ];
}

/** Normalised disposition text → what it does. Built from the lists above. */
export const DISPOSITION_RULES: Readonly<Record<string, DispositionRule>> = Object.freeze(
  Object.fromEntries(listedDispositions().map((d) => [normalizeDisposition(d.text), rule(d.status, d.wrongNumber)] as const)),
);

/** Normalised disposition text → status, for the dispositions that set one. */
export const DEFAULT_DISPOSITION_MAP: Readonly<Record<string, LeadStatus>> = Object.freeze(
  Object.fromEntries(
    Object.entries(DISPOSITION_RULES)
      .filter((entry): entry is [string, DispositionRule & { status: LeadStatus }] => entry[1].status !== null)
      .map(([key, r]) => [key, r.status] as const),
  ),
);

/** What a disposition does, or null when it isn't listed (or is blank). */
export function dispositionRule(
  text: string | null | undefined,
  rules: Readonly<Record<string, DispositionRule>> = DISPOSITION_RULES,
): DispositionRule | null {
  const key = normalizeDisposition(text);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(rules, key) ? rules[key] : null;
}

/** The status a disposition sets, or null when it sets none (not listed, blank, or note only). */
export function statusForDisposition(
  text: string | null | undefined,
  map: Readonly<Record<string, LeadStatus>> = DEFAULT_DISPOSITION_MAP,
): LeadStatus | null {
  const key = normalizeDisposition(text);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}
