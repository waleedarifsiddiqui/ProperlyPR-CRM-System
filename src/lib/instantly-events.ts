import type { LeadStatus } from "./status-values";

/**
 * Instantly.ai events → what the CRM does with them (unit 2.7; done rules
 * instantly.md 2–5). Pure data and text helpers, safe anywhere.
 *
 * Instantly posts one webhook delivery per event (`event_type`), naming the
 * lead by its email address. The webhook (src/server/instantly.ts) looks the
 * type up here:
 *
 * - every kind lands on the lead's timeline as one entry (`timelineLine`);
 * - a few move the status (`status`), and only ever forward (`moveStatus`);
 * - an unsubscribe marks the lead do not email (`doNotEmail`), as does a
 *   reply that only says "stop" (`isStopReply`);
 * - a bounce adds a Review item "email bounced" (`bounce`) and changes nothing.
 *
 * THE MAPPING (user decision 2026-12-20, decisions.md "Instantly (phase 2b)":
 * a real reply sets Email requested; Instantly's own "interested" label sets
 * Interested):
 *
 *   reply received ............ Email requested
 *   lead interested ........... Interested
 *   lead meeting booked ....... Meeting booked
 *   lead not interested ....... Not interested
 *   lead unsubscribed ......... do not email (no status change)
 *   email bounced ............. Review item "email bounced" (no status change)
 *   everything else ........... timeline entry only: sent, opened, clicked,
 *                               auto-reply, campaign completed, out of office,
 *                               wrong person, meeting completed, won (Instantly's
 *                               "closed"), no show, neutral.
 *
 * Wrong person is a timeline entry only: Review's "wrong number" item is
 * about the phone, and no Review reason fits an address that reached the
 * wrong person.
 *
 * Event type names: Instantly's webhook guide
 * (https://developer.instantly.ai/guides/webhook-events.md) and the `event_type`
 * enum of `POST /api/v2/webhooks` (https://api.instantly.ai/openapi/api_v2.json),
 * read 2026-12-20. The two disagree on the click event (`link_clicked` in the
 * guide, `email_link_clicked` in the enum), so both are listed. Any other name
 * (a custom label, `account_error`, ...) is answered and logged as ignored.
 *
 * NEVER BACKWARDS (done rule instantly.md 3). Instantly only moves a lead up
 * this ladder, never down or sideways, and never to New:
 *
 *   New → No answer / Voicemail / Not connected → Not interested
 *       → Email requested / Requested more info → Interested → Meeting booked
 *       → Won (unit 4.1b: the top; no event maps to it, so a won lead stays Won)
 *
 * A lead whose status is Do not call is never moved by Instantly. A lead
 * flagged do not call with another status follows the ladder like any lead
 * (the JustCall rule of unit 2.1: the status may change, the flag and every
 * outreach block stay). So a reply never takes an Interested lead to Email
 * requested, and Instantly's "Not interested" on a Meeting booked lead leaves
 * it Meeting booked with a timeline note saying so (a person changes it in
 * the CRM if Instantly was right).
 */

export type InstantlyEventKind =
  | "sent"
  | "opened"
  | "clicked"
  | "reply"
  | "auto_reply"
  | "bounced"
  | "unsubscribed"
  | "completed"
  | "interested"
  | "not_interested"
  | "meeting_booked"
  | "meeting_completed"
  | "won"
  | "no_show"
  | "out_of_office"
  | "wrong_person"
  | "neutral";

export interface InstantlyEventRule {
  kind: InstantlyEventKind;
  /** What the event is, as the timeline says it. */
  label: string;
  /** The status it moves the lead to (forward only), or null: timeline entry only. */
  status: LeadStatus | null;
  /** An unsubscribe: marks the lead do not email (done rule 4). */
  doNotEmail: boolean;
  /** A bounce: a Review item "email bounced" on the lead (done rule 5). */
  bounce: boolean;
}

const rule = (kind: InstantlyEventKind, label: string, status: LeadStatus | null = null, extra: Partial<InstantlyEventRule> = {}): InstantlyEventRule => ({
  kind,
  label,
  status,
  doNotEmail: false,
  bounce: false,
  ...extra,
});

/** Instantly's event type name → what it does. */
const RULES: readonly [string, InstantlyEventRule][] = [
  ["email_sent", rule("sent", "Email sent")],
  ["email_opened", rule("opened", "Email opened")],
  ["link_clicked", rule("clicked", "Link clicked")],
  ["email_link_clicked", rule("clicked", "Link clicked")],
  ["reply_received", rule("reply", "Replied", "email_requested")],
  ["auto_reply_received", rule("auto_reply", "Auto-reply")],
  ["email_bounced", rule("bounced", "Bounced", null, { bounce: true })],
  ["lead_unsubscribed", rule("unsubscribed", "Unsubscribed", null, { doNotEmail: true })],
  ["campaign_completed", rule("completed", "Campaign finished")],
  ["lead_interested", rule("interested", "Marked Interested in Instantly", "interested")],
  ["lead_not_interested", rule("not_interested", "Marked Not interested in Instantly", "not_interested")],
  ["lead_meeting_booked", rule("meeting_booked", "Meeting booked in Instantly", "meeting_booked")],
  ["lead_meeting_completed", rule("meeting_completed", "Meeting completed in Instantly")],
  ["lead_closed", rule("won", "Marked Won in Instantly")],
  ["lead_no_show", rule("no_show", "Marked No show in Instantly")],
  ["lead_out_of_office", rule("out_of_office", "Out of office")],
  ["lead_wrong_person", rule("wrong_person", "Marked Wrong person in Instantly")],
  ["lead_neutral", rule("neutral", "Marked Neutral in Instantly")],
];

/** Every event type the CRM handles, with what it does (for tests, docs and Settings → Instantly). */
export function listedInstantlyEvents(): { type: string; rule: InstantlyEventRule }[] {
  return RULES.map(([type, r]) => ({ type, rule: r }));
}

const BY_TYPE: ReadonlyMap<string, InstantlyEventRule> = new Map(RULES);

/** What an event type does, or null for a name the CRM doesn't handle (logged as ignored). */
export function instantlyEventRule(type: string | null | undefined): InstantlyEventRule | null {
  if (typeof type !== "string") return null;
  return BY_TYPE.get(type.trim().toLowerCase()) ?? null;
}

/**
 * Instantly's interest-status codes (`lt_interest_status` on its lead
 * object), for reference and for reading a payload that carries one.
 */
export const INSTANTLY_INTEREST_STATUS: Readonly<Record<number, string>> = Object.freeze({
  1: "Interested",
  2: "Meeting Booked",
  3: "Meeting Completed",
  4: "Won",
  0: "Out of Office",
  [-1]: "Not Interested",
  [-2]: "Wrong Person",
  [-3]: "Lost",
  [-4]: "No Show",
});

// --- Never backwards -------------------------------------------------------------

/**
 * How far along a lead is, for Instantly's purposes (higher is warmer). Do
 * not call isn't on the ladder: Instantly never moves it.
 */
export const INSTANTLY_STATUS_RANK: Readonly<Record<Exclude<LeadStatus, "do_not_call">, number>> = Object.freeze({
  new: 0,
  no_answer: 1,
  voicemail: 1,
  not_connected: 1,
  not_interested: 2,
  email_requested: 3,
  requested_more_info: 3,
  interested: 4,
  meeting_booked: 5,
  // Unit 3.7a-1: closed for now is a lead we never reached (a reply lifts it), nurture one that talked to
  // us and isn't ready (like Not interested), a callback is as warm as an email request, and a missed
  // meeting is as warm as Interested (a reply saying "interested" doesn't move it).
  closed_for_now: 1,
  nurture: 2,
  callback_requested: 3,
  missed_meeting: 4,
  // Unit 4.1b: Won is the top of the ladder, so no Instantly event moves a won lead (none maps to Won).
  won: 6,
});

/**
 * Whether Instantly may move a lead from `current` to `target`: only up the
 * ladder, never to New, never away from Do not call.
 */
export function moveStatus(current: LeadStatus, target: LeadStatus | null): boolean {
  if (!target || target === current || target === "new" || target === "do_not_call") return false;
  if (current === "do_not_call") return false;
  return INSTANTLY_STATUS_RANK[target] > INSTANTLY_STATUS_RANK[current];
}

// --- Reading the text of an event ------------------------------------------------

/**
 * The reply's own words: everything before the quoted earlier message
 * ("On Mon, … wrote:", "-----Original Message-----", "From: …", or lines
 * starting with ">"), trimmed.
 */
const MAIL_APP_FOOTER =
  /^(sent from my\b|sent from (mail|yahoo|outlook|gmail|aol)\b|sent from .{0,40}\b(iphone|ipad|android|samsung|galaxy|mobile|phone)\b|get outlook for\b|sent via\b|sent with\b|download outlook for\b)/i;

export function replyOwnText(text: string | null | undefined): string {
  if (!text) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) break;
    if (/^On .{0,200}wrote:?$/i.test(trimmed)) break;
    // The same header split over two lines (Gmail's plain text wraps it): "On Mon, … <a@b.com>" / "wrote:".
    if (/^On .{0,200}$/i.test(trimmed) && /^(\S+@\S+>?\s*)?wrote:?$/i.test(lines[index + 1]?.trim() ?? "")) break;
    if (/^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}/i.test(trimmed)) break;
    if (/^(From|Sent|De|Von):\s/i.test(trimmed) && kept.some((k) => k.trim())) break;
    if (/^_{5,}$/.test(trimmed)) break;
    // A phone's or mail app's footer ends the reply's own words.
    if (MAIL_APP_FOOTER.test(trimmed)) break;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/** The first non-empty line of the reply's own words, at most `max` characters. */
export function replyFirstLine(text: string | null | undefined, max = 200): string {
  const first = replyOwnText(text)
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "";
  return first.length <= max ? first : `${first.slice(0, max - 1)}…`;
}

/**
 * What a "stop" request says, whole, after dropping case and punctuation,
 * a "please" before or after, a "thanks" after, and a list it should come off
 * ("from your mailing list", "off this list", ...).
 */
const STOP_CORES: ReadonlySet<string> = new Set([
  "stop",
  "unsubscribe",
  "unsubscribe me",
  "remove",
  "remove me",
  "opt out",
  "opt me out",
  "take me off",
  "stop emailing",
  "stop emailing me",
  "stop contacting me",
  "stop sending",
  "stop sending me emails",
  "do not email me",
  "don t email me",
  "do not contact me",
  "don t contact me",
  "no more emails",
]);
const STOP_LIST = /\s(from|off)\s(your|this|the|our|my|all)(\s(mailing|email|e mail|contact|distribution))?\s?(list|lists|emails)?$/;

function normalizeLine(line: string): string {
  return line.toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
}

function isStopRequest(line: string): boolean {
  let words = normalizeLine(line);
  words = words.replace(/^(please|pls|kindly)\s/, "");
  words = words.replace(/\s(please|pls|thanks|thank you|thx|asap|now)$/, "");
  words = words.replace(/\s(ever again|again|anymore|any more)$/, "");
  words = words.replace(/\s(please|pls)$/, "");
  const core = words.replace(STOP_LIST, "");
  // "Take me off your list": the list took the "off" with it.
  if (core !== words && core === "take me") return true;
  return STOP_CORES.has(core);
}

/**
 * A reply whose own words are only "stop", "unsubscribe", "remove me" and the
 * like, which marks the lead do not email (done rule instantly.md 4). Around
 * the request it allows what people's mail adds: a short sign-off right
 * under it ("Thanks", a name), a phone's or mail app's footer ("Sent from my
 * iPhone", cut off by `replyOwnText`), the quoted earlier email, and a
 * signature block after a blank line (a few short lines: a name, a title, an
 * address, a phone). Anything that reads like more of a message (a line over
 * eight words, a question) makes it an ordinary reply.
 */
export function isStopReply(text: string | null | undefined): boolean {
  const own = replyOwnText(text);
  if (!own || own.length > 600) return false;
  const paragraphs = own
    .split(/\n\s*\n/)
    .map((p) => p.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((p) => p.length > 0);
  if (!paragraphs.length) return false;
  const [first, ...rest] = paragraphs;
  // The first line must be the whole request; a short sign-off under it is fine.
  if (!isStopRequest(first[0])) return false;
  if (!first.slice(1).every((l) => normalizeLine(l).split(" ").length <= 3 && !l.includes("?"))) return false;
  // After a blank line: a signature block at most, never more of a message.
  const signature = rest.flat();
  if (signature.length > 8) return false;
  return signature.every(isSignatureLine);
}

/**
 * A line of a signature block: no question, and at most eight words, or at
 * most eight per part when it is one line of parts ("Jane Doe | Director |
 * Red Bank Free Clinic | (732) 555-0100").
 */
function isSignatureLine(line: string): boolean {
  if (line.includes("?")) return false;
  return line.split(/\s[|•·]\s|\s[-–—]\s/).every((part) => normalizeLine(part).split(" ").filter(Boolean).length <= 8);
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/** What the timeline entry needs from an event. */
export interface InstantlyEventText {
  subject?: string | null;
  replySnippet?: string | null;
  replyText?: string | null;
  bounceType?: string | null;
  bounceReason?: string | null;
  campaignName?: string | null;
  step?: number | null;
  variant?: number | null;
}

/**
 * The timeline entry's text: a short first line ("Email opened: Spring
 * outreach", "Replied: Sounds good, send details", "Bounced (hard): mailbox
 * doesn't exist") and a second line naming the campaign and step.
 */
export function timelineLine(rule: InstantlyEventRule, event: InstantlyEventText): string {
  let head = rule.label;
  if (rule.kind === "reply" || rule.kind === "auto_reply") {
    const words = replyFirstLine(event.replySnippet || event.replyText, 200) || replyFirstLine(event.replyText, 200);
    if (words) head = `${rule.label}: ${words}`;
  } else if (rule.kind === "bounced") {
    const type = event.bounceType && event.bounceType !== "unknown" ? ` (${clip(event.bounceType, 20)})` : "";
    head = `${rule.label}${type}${event.bounceReason ? `: ${clip(event.bounceReason, 200)}` : ""}`;
  } else if ((rule.kind === "sent" || rule.kind === "opened" || rule.kind === "clicked") && event.subject) {
    head = `${rule.label}: ${clip(event.subject, 200)}`;
  }
  const where = [
    event.campaignName ? `Campaign: ${clip(event.campaignName, 120)}` : null,
    typeof event.step === "number" ? `step ${event.step}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return where ? `${head}\n${where}` : head;
}
