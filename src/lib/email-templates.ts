import { BODY_MAX, SUBJECT_MAX } from "./email";
import { formatPhone, normalizePhone } from "./phone";
import { EASTERN, formatTimeIn } from "./time";

/**
 * Email templates (unit 3.7a-2; done rule `docs/done/follow-up.md` 7: "A
 * 'Send email' step opens the compose panel pre-filled from a template for
 * that step, editable by admins on Settings"). Pure and safe in the browser:
 * Settings' editor and the compose panel check with these, and the server
 * (src/server/email-templates.ts) checks again.
 *
 * A template is a row of `email_templates` keyed by `key`. The keys are the
 * follow-up steps that send an email (`follow_up.…`). The defaults below are
 * also inserted by migrations 0029 and 0033 (and rewritten by 0037), so the
 * feature works on day one; a key with no row (a database wiped by hand)
 * falls back to them. Unit 5.2 (done rule inbox-templates.md 6) adds no other
 * templates and no snippets: the AI writes the emails, and these stay as the
 * fallback when it isn't set up or a draft fails.
 *
 * Placeholders are `{first_name}`, `{organization}`, `{company_phone}`,
 * `{agreed_time}` and (unit 3.7c) `{meeting_link}`, which since unit 3.13 is
 * the Google Meet link of the meeting on the calendar at the agreed time, when
 * the CRM has one (else the rep pastes it). The compose panel fills them from the lead
 * and the company's settings; a value the CRM doesn't have is left in the
 * text as it is (`{agreed_time}`), named above the message, and the step's
 * Send waits until it is replaced. Nothing is guessed.
 *
 * Unit 5.2 (done rule follow-up.md 9b, "remove rep name theyre all from
 * properly pr"): never the rep's name or phone; `{rep_name}` and
 * `{rep_phone}` are gone. Unit 3.23 (done rule sender-identity.md 2,
 * superseding 9b's "ProperlyPR" sign-off): every email ends with Hunza
 * Khan's signature, appended by the server when it is sent
 * (src/lib/signature.ts), so the shipped texts end at their closing
 * ("Best,") with no sign-off of their own. `{company_phone}` stays a
 * placeholder an admin may use in the text; on a line of its own it is
 * dropped while no company phone is set (`fillTemplate`), anywhere else in a
 * line it is treated like any other placeholder with no value: left in,
 * named, and Send waits.
 */

export const FOLLOW_UP_TEMPLATE_KEYS = [
  "follow_up.email_requested.first",
  "follow_up.email_requested.again",
  "follow_up.nurture.30",
  "follow_up.nurture.60",
  "follow_up.nurture.90",
  // Unit 3.7c (done rule follow-up.md 10): track 2's emails. Unit 3.13 (ai-meeting-drafts.md) gives the last
  // four an AI draft (src/lib/ai-draft.ts `MEETING_DRAFT_KEYS`); these stay their fallback. The invite has none.
  "follow_up.meeting.invite",
  "follow_up.meeting.confirm",
  "follow_up.meeting.link",
  "follow_up.missed_meeting.new_times",
  "follow_up.missed_meeting.day3",
] as const;
export type FollowUpTemplateKey = (typeof FOLLOW_UP_TEMPLATE_KEYS)[number];

export function isFollowUpTemplateKey(value: unknown): value is FollowUpTemplateKey {
  return typeof value === "string" && (FOLLOW_UP_TEMPLATE_KEYS as readonly string[]).includes(value);
}

export interface TemplateText {
  subject: string;
  body: string;
}

/** How Settings names each template and says which steps use it. */
export const FOLLOW_UP_TEMPLATE_INFO: Record<FollowUpTemplateKey, { name: string; usedFor: string }> = {
  "follow_up.email_requested.first": {
    name: "The email they asked for",
    usedFor: "Email requested follow-up: “Send the email within 15 min”.",
  },
  "follow_up.email_requested.again": {
    name: "Email again after a missed call",
    usedFor: "Email requested follow-up: “Email again, right after the missed call”, when the Day 3 call isn't answered.",
  },
  "follow_up.nurture.30": {
    name: "Nurture: 30-day check-in",
    usedFor: "Nurture follow-up: “Call and email after 30 days”.",
  },
  "follow_up.nurture.60": {
    name: "Nurture: 60-day check-in",
    usedFor: "Nurture follow-up: “Call and email after 60 days”.",
  },
  "follow_up.nurture.90": {
    name: "Nurture: 90-day check-in",
    usedFor:
      "Nurture follow-up: “Call and email, every 90 days”, and after Not interested: “First check-in after 90 days” and every 90 days after.",
  },
  "follow_up.meeting.invite": {
    name: "Meeting booked: the email with the invite",
    usedFor:
      "Meeting booked follow-up: “Invite and email within 15 min”. Since Run 3 that step is done by the calendar invite from the company calendar (Prepare invite), so the CRM no longer opens this template (kept as it is).",
  },
  "follow_up.meeting.confirm": {
    name: "Meeting booked: confirm, the day before",
    usedFor: "Meeting booked follow-up: “Email to confirm, the day before”.",
  },
  "follow_up.meeting.link": {
    name: "Meeting booked: the link, the morning of",
    usedFor: "Meeting booked follow-up: “Call, then email the link, the morning of”.",
  },
  "follow_up.missed_meeting.new_times": {
    name: "Missed meeting: new times",
    usedFor: "Missed meeting follow-up: “Email new times after 15 min”.",
  },
  "follow_up.missed_meeting.day3": {
    name: "Missed meeting: Day 3 email",
    usedFor: "Missed meeting follow-up: “Day 3 email”.",
  },
};

/**
 * The templates as they ship. Migrations 0029 (the first five) and 0033
 * (track 2's five) inserted the texts signed by the rep; migration 0037
 * (unit 5.2) rewrote any row still holding that text to the ProperlyPR-signed
 * texts, and migration 0043 (unit 3.23) takes that sign-off ("ProperlyPR",
 * "{company_phone}") off the end, leaving exactly these. Each ends at its
 * closing ("Best,"): Hunza Khan's signature is appended when the email is
 * sent (src/lib/signature.ts), so a template never signs itself. Written as
 * ProperlyPR ("we"), plain text, as the compose panel sends it.
 */
export const DEFAULT_FOLLOW_UP_TEMPLATES: Record<FollowUpTemplateKey, TemplateText> = {
  "follow_up.email_requested.first": {
    subject: "ProperlyPR: the information you asked for",
    body: [
      "Hi {first_name},",
      "",
      "Thank you for your interest in ProperlyPR. As promised, here is a short overview: we help organizations like {organization} get their story in front of the right press, from finding the angle to placing it with reporters who cover your field.",
      "",
      "If there is anything specific you'd like to see, such as examples of our work or pricing, just reply and we'll send it over.",
      "",
      "We'll give you a call in a couple of days to answer any questions. If it's easier, just reply here.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.email_requested.again": {
    subject: "Following up on our email to {organization}",
    body: [
      "Hi {first_name},",
      "",
      "We tried calling just now to follow up on the information we sent over and missed you.",
      "",
      "Did you have a chance to look at it? We're happy to walk you through it on a short call; just reply with a time that suits you.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.nurture.30": {
    subject: "Checking in from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "It's been about a month since we spoke, so we wanted to check in and see how things are going at {organization}.",
      "",
      "If press coverage is on your list for the coming months, we'd be glad to share a few ideas. Just reply here.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.nurture.60": {
    subject: "A quick hello from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "We hope all is well at {organization}. We're checking in once more in case your plans have changed since we last spoke.",
      "",
      "If you'd like to talk about getting {organization} in the news, just reply here.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.nurture.90": {
    subject: "Checking in from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "It's been a little while, so we wanted to check in and see what's coming up at {organization}.",
      "",
      "Whenever press coverage is a priority, we're happy to help. Just reply here.",
      "",
      "Best,",
    ].join("\n"),
  },
  // Unit 3.7c: migration 0033 inserted these five.
  "follow_up.meeting.invite": {
    subject: "Our meeting: {agreed_time}",
    body: [
      "Hi {first_name},",
      "",
      "Thank you for your time today. As agreed, we'll meet on {agreed_time}. We've sent you a calendar invite with the details.",
      "",
      "In the meeting we'll talk about what {organization} wants to achieve and how we can help get your story in front of the right press.",
      "",
      "If the time stops working for you, just reply and we'll find another.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.meeting.confirm": {
    subject: "Confirming our meeting: {agreed_time}",
    body: [
      "Hi {first_name},",
      "",
      "A quick note to confirm our meeting on {agreed_time}. The calendar invite has the details.",
      "",
      "If anything has changed, just reply here and we'll find a new time.",
      "",
      "Looking forward to it,",
    ].join("\n"),
  },
  "follow_up.meeting.link": {
    subject: "The link for our meeting today",
    body: [
      "Hi {first_name},",
      "",
      "Looking forward to our meeting today, {agreed_time}. Here is the link to join:",
      "",
      "{meeting_link}",
      "",
      "If you need to reach us before then, just reply here.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.missed_meeting.new_times": {
    subject: "Finding a new time for our meeting",
    body: [
      "Hi {first_name},",
      "",
      "Sorry we missed each other for our meeting. We know things come up.",
      "",
      "We'd still like to talk about getting {organization} in front of the right press. Could you reply with a day and time that work for you this week or next? We'll send a new invite.",
      "",
      "Best,",
    ].join("\n"),
  },
  "follow_up.missed_meeting.day3": {
    subject: "Following up on our meeting",
    body: [
      "Hi {first_name},",
      "",
      "We wanted to follow up on the meeting we missed. If a conversation about press coverage for {organization} is still of interest, we'd be glad to find a time that suits you; just reply with what works.",
      "",
      "If now isn't the right time, that's fine too. Let us know and we'll check back later.",
      "",
      "Best,",
    ].join("\n"),
  },
};

// --- Placeholders -------------------------------------------------------------------

export const PLACEHOLDER_NAMES = ["first_name", "organization", "company_phone", "agreed_time", "meeting_link"] as const;
export type PlaceholderName = (typeof PLACEHOLDER_NAMES)[number];

/** What each placeholder becomes, for the list beside Settings' editor and the compose panel's warning. */
export const PLACEHOLDERS: Record<PlaceholderName, { token: string; label: string; source: string; missing: string }> = {
  first_name: {
    token: "{first_name}",
    label: "Contact's first name",
    source: "The first word of the lead's contact name.",
    missing: "the lead has no contact name",
  },
  organization: {
    token: "{organization}",
    label: "Organization",
    source: "The organization's name.",
    missing: "the lead has no organization name",
  },
  // Unit 5.2 (done rule follow-up.md 9b): the one shared number, not the rep's. Since unit 3.23 it is in Hunza's
  // signature, added to every email, so a template needs it only to mention the number in its own words.
  company_phone: {
    token: "{company_phone}",
    label: "Company phone",
    source:
      "The company phone set on Settings → Company phone (it is already in the signature every email ends with). On a line of its own the line is left out while none is set; anywhere else it must be set or replaced.",
    missing: "no company phone is set: an admin adds it on Settings → Company phone, or delete it from the text",
  },
  agreed_time: {
    token: "{agreed_time}",
    label: "Agreed time",
    source: "The lead's agreed time (the call-back or meeting time), in the lead's own time zone (Eastern when it isn't known).",
    missing: "the lead has no agreed time",
  },
  // Unit 3.7c left this always unfilled (the rep's calendar made the link). Unit 3.13: since the CRM books
  // every meeting on the company calendar (3.19a/b), it fills the Google Meet link of the meeting on the
  // calendar at the lead's agreed time; with none (no meeting there, or Google made no link) it stays in
  // the text and the step's Send waits until the rep pastes the link in its place.
  meeting_link: {
    token: "{meeting_link}",
    label: "Meeting link",
    source:
      "The Google Meet link of the meeting on the company calendar at the lead's agreed time. When the CRM has none, the rep pastes the link from the calendar invite, and Send waits until they do.",
    missing: "the CRM has no Google Meet link for a meeting at the lead's agreed time: paste it from the calendar invite",
  },
};

const PLACEHOLDER_PATTERN = /\{([a-z_]+)\}/g;
/** A line that is only the company phone placeholder (unit 5.2's sign-off ended with one; an admin's template may too). */
const COMPANY_PHONE_LINE = /^[ \t]*\{company_phone\}[ \t]*$/;

export function isPlaceholderName(value: string): value is PlaceholderName {
  return (PLACEHOLDER_NAMES as readonly string[]).includes(value);
}

/** The values the compose panel fills in; null when the CRM doesn't have one. */
export type TemplateValues = Record<PlaceholderName, string | null>;

/** A template with its placeholders filled, and the ones that had no value (left in the text). */
export interface FilledTemplate extends TemplateText {
  missing: PlaceholderName[];
}

function fillText(text: string, values: TemplateValues, missing: Set<PlaceholderName>): string {
  // With no company phone, a line that is only {company_phone} goes (the line and its line break, nothing else).
  const lines = values.company_phone?.trim() ? text : text.split("\n").filter((line) => !COMPANY_PHONE_LINE.test(line)).join("\n");
  return lines.replace(PLACEHOLDER_PATTERN, (token, name: string) => {
    if (!isPlaceholderName(name)) return token;
    const value = values[name]?.trim();
    if (!value) {
      missing.add(name);
      return token;
    }
    return value;
  });
}

/** Fills the placeholders the CRM has values for; the others stay as typed and are listed in `missing`. */
export function fillTemplate(template: TemplateText, values: TemplateValues): FilledTemplate {
  const missing = new Set<PlaceholderName>();
  const subject = fillText(template.subject, values, missing);
  const body = fillText(template.body, values, missing);
  return { subject, body, missing: PLACEHOLDER_NAMES.filter((name) => missing.has(name)) };
}

/** The known placeholders still in a draft ("{agreed_time}"), in order, once each. */
export function unfilledPlaceholders(...texts: string[]): PlaceholderName[] {
  const found = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(PLACEHOLDER_PATTERN)) found.add(match[1]);
  return PLACEHOLDER_NAMES.filter((name) => found.has(name));
}

/** Why a step's email can't be sent yet: a placeholder still in it. Null when there is none. */
export function unfilledMessage(names: readonly PlaceholderName[]): string | null {
  if (!names.length) return null;
  const tokens = names.map((name) => PLACEHOLDERS[name].token).join(", ");
  return `Replace ${tokens} before sending: the CRM had nothing to fill ${names.length === 1 ? "it" : "them"} with.`;
}

/** "Sehar Khan" → "Sehar"; null for nothing. */
export function firstName(personName: string | null | undefined): string | null {
  const first = personName?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/**
 * The agreed time as the email says it, in the lead's own zone (Eastern when
 * it isn't known): "Tuesday, January 5 at 2:30 PM CT".
 */
export function formatAgreedForEmail(instant: Date | string, zone: { zone: string; label: string } | null): string {
  const id = zone?.zone ?? EASTERN;
  const at = new Date(instant);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: id, weekday: "long", month: "long", day: "numeric" }).format(at);
  return `${day} at ${formatTimeIn(at, id)} ${zone?.label ?? "ET"}`;
}

/**
 * The values for a lead and the company (the server reads them; the browser
 * never chooses them). `companyPhone`: 10 digits from Settings → Company
 * phone, or null. Nothing about the person writing goes in (follow-up.md 9b).
 */
export function templateValues(input: {
  personName: string | null;
  organizationName: string | null;
  companyPhone: string | null;
  agreedTime: Date | string | null;
  zone: { zone: string; label: string } | null;
  /** Unit 3.13: the Google Meet link of the meeting on the calendar at the agreed time, or null (the rep pastes it). */
  meetingLink?: string | null;
}): TemplateValues {
  return {
    first_name: firstName(input.personName),
    organization: input.organizationName?.trim() || null,
    company_phone: input.companyPhone ? formatPhone(input.companyPhone) : null,
    agreed_time: input.agreedTime ? formatAgreedForEmail(input.agreedTime, input.zone) : null,
    meeting_link: input.meetingLink?.trim() || null,
  };
}

// --- Settings' editor -----------------------------------------------------------------

export type TemplateInputResult = { ok: true; template: TemplateText } | { ok: false; field: "subject" | "body"; error: string };

/**
 * Reads a template from Settings: a subject on one line (1 to 200 characters
 * once trimmed), a body (1 to 20,000 characters, line breaks kept), and only
 * the known placeholders (a typo such as `{frist_name}` would otherwise reach
 * a client as typed; since unit 5.2 `{rep_name}` and `{rep_phone}` are
 * refused the same way).
 */
export function parseTemplateInput(input: unknown): TemplateInputResult {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const subject = typeof raw.subject === "string" ? raw.subject.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim() : "";
  const body = typeof raw.body === "string" ? raw.body.replace(/\r\n?/g, "\n").replace(/\s+$/, "").replace(/^\s*\n/, "") : "";
  if (!subject) return { ok: false, field: "subject", error: "Give the template a subject." };
  if (subject.length > SUBJECT_MAX) return { ok: false, field: "subject", error: `The subject can be up to ${SUBJECT_MAX} characters.` };
  if (!body.trim()) return { ok: false, field: "body", error: "Write the template's message." };
  if (body.length > BODY_MAX) return { ok: false, field: "body", error: `The message can be up to ${BODY_MAX.toLocaleString("en-US")} characters.` };
  for (const [field, text] of [["subject", subject], ["body", body]] as const) {
    for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
      if (!isPlaceholderName(match[1])) {
        const retired = match[1] === "rep_name" || match[1] === "rep_phone";
        return {
          ok: false,
          field,
          error: retired
            ? `${match[0]} is no longer used: every email ends with Hunza Khan's signature (Settings → Email signature), never the rep's name or phone.`
            : `${match[0]} isn't a placeholder the CRM knows. Use ${PLACEHOLDER_NAMES.map((n) => PLACEHOLDERS[n].token).join(", ")}.`,
        };
      }
    }
  }
  return { ok: true, template: { subject, body } };
}

/** A template as Settings shows it. */
export interface TemplateView extends TemplateText {
  key: FollowUpTemplateKey;
  name: string;
  usedFor: string;
  /** Whether it is the text that ships (so "Put back the default" has nothing to do). */
  isDefault: boolean;
  /** ISO instant of the last save by an admin, or null if never changed. */
  updatedAt: string | null;
  updatedByName: string | null;
}

// --- Phone numbers on Settings ------------------------------------------------------------

export type PhoneInputResult = { ok: true; phone: string | null } | { ok: false; error: string };

/**
 * A US phone number from Settings (10 digits, any punctuation, an optional
 * +1), or empty to clear it. "Your phone" (Your details) and, since unit
 * 5.2, the company phone (Company phone) both read it this way.
 */
export function parseRepPhone(input: unknown): PhoneInputResult {
  if (input === null || input === undefined) return { ok: true, phone: null };
  if (typeof input !== "string") return { ok: false, error: "Enter a phone number." };
  if (!input.trim()) return { ok: true, phone: null };
  const phone = normalizePhone(input);
  if (!phone) return { ok: false, error: "Enter a US phone number with its area code, like (415) 555-0100." };
  return { ok: true, phone };
}

/** Settings → Company phone (unit 5.2): the same rule as `parseRepPhone`. */
export const parseCompanyPhone = parseRepPhone;
