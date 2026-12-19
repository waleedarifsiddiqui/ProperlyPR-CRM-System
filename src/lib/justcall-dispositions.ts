import type { LeadStatus } from "./status-values";

/**
 * JustCall dispositions → CRM statuses (unit 2.1).
 *
 * When a rep sets a disposition on a call in JustCall, the webhook
 * (src/server/justcall.ts) looks it up here and, if it is listed, moves the
 * lead to that status. A disposition that isn't listed changes nothing; the
 * lead's timeline says "JustCall disposition 'X' is not mapped to a status".
 *
 * THE USER WILL ADJUST THIS LIST to the team's real JustCall dispositions
 * (JustCall → Settings → Dispositions). Add a line under the status it
 * should set. Spelling, capitals, spaces and punctuation don't matter: both
 * sides are compared in normalised form (lower case, letters and digits only),
 * so "No-answer", "no answer" and "NO ANSWER" are the same entry. A
 * disposition must not be listed under two statuses (a unit test checks).
 * There is no admin screen for this yet; it is changed here, in code.
 *
 * Do not call is sticky: a disposition listed under it sets the lead's
 * do-not-call flag, and nothing from JustCall can ever clear the flag.
 */
const DISPOSITIONS_BY_STATUS: Readonly<Partial<Record<LeadStatus, readonly string[]>>> = {
  interested: ["interested"],
  meeting_booked: ["meeting booked", "meeting scheduled", "appointment set", "demo booked"],
  requested_more_info: ["requested more info", "send info", "more info"],
  email_requested: ["email requested", "send email", "email"],
  not_interested: ["not interested", "no interest", "declined"],
  no_answer: ["no answer", "no-answer", "unanswered", "missed"],
  not_connected: ["busy", "wrong number", "not connected", "failed", "disconnected", "invalid number"],
  voicemail: ["voicemail", "left voicemail", "left vm", "vm"],
  do_not_call: ["do not call", "dnc", "don't call", "remove", "do not contact"],
};

/** Lower case, letters and digits only: "Don't call" → "dontcall". */
export function normalizeDisposition(text: string | null | undefined): string {
  return (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Normalised disposition text → status. Built from the list above. */
export const DEFAULT_DISPOSITION_MAP: Readonly<Record<string, LeadStatus>> = Object.freeze(
  Object.fromEntries(
    (Object.entries(DISPOSITIONS_BY_STATUS) as [LeadStatus, readonly string[]][]).flatMap(([status, texts]) =>
      texts.map((text) => [normalizeDisposition(text), status] as const),
    ),
  ),
);

/** Every listed disposition with its status, as written above (for tests and docs). */
export function listedDispositions(): { text: string; status: LeadStatus }[] {
  return (Object.entries(DISPOSITIONS_BY_STATUS) as [LeadStatus, readonly string[]][]).flatMap(([status, texts]) =>
    texts.map((text) => ({ text, status })),
  );
}

/** The status a disposition sets, or null when it isn't listed (or is blank). */
export function statusForDisposition(
  text: string | null | undefined,
  map: Readonly<Record<string, LeadStatus>> = DEFAULT_DISPOSITION_MAP,
): LeadStatus | null {
  const key = normalizeDisposition(text);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}
