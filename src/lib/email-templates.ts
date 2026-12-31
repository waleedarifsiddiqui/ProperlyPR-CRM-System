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
 * A template is a row of `email_templates` keyed by `key`. This unit's keys
 * are the follow-up steps that send an email (`follow_up.…`); unit 5.2 adds
 * other keys (and personal snippets) to the same table. The defaults below
 * are also inserted by migration 0029, so the feature works on day one; a
 * key with no row (a database wiped by hand) falls back to them.
 *
 * Placeholders are `{first_name}`, `{organization}`, `{rep_name}`,
 * `{rep_phone}`, `{agreed_time}` and (unit 3.7c) `{meeting_link}`, which
 * the CRM never fills: the rep pastes the link. The compose panel fills them from the
 * lead and the person writing; a value the CRM doesn't have is left in the
 * text as it is (`{rep_phone}`), named above the message, and the step's
 * Send waits until it is replaced. Nothing is guessed.
 */

export const FOLLOW_UP_TEMPLATE_KEYS = [
  "follow_up.email_requested.first",
  "follow_up.email_requested.again",
  "follow_up.nurture.30",
  "follow_up.nurture.60",
  "follow_up.nurture.90",
  // Unit 3.7c (done rule follow-up.md 10): track 2's emails. Templates only: no AI draft (rule 9a names five emails).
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
    usedFor: "Meeting booked follow-up: “Invite and email within 15 min”. The rep sends the calendar invite from their own calendar.",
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
 * The templates as they ship (migration 0029 inserts exactly the first five,
 * migration 0033 track 2's five; tests/unit/follow-up-surfaces.test.ts and
 * follow-up-meeting.test.ts check they agree). Plain text, as
 * the compose panel sends it.
 */
export const DEFAULT_FOLLOW_UP_TEMPLATES: Record<FollowUpTemplateKey, TemplateText> = {
  "follow_up.email_requested.first": {
    subject: "ProperlyPR: the information you asked for",
    body: [
      "Hi {first_name},",
      "",
      "Thank you for your interest in ProperlyPR. As promised, here is a short overview: we help organizations like {organization} get their story in front of the right press, from finding the angle to placing it with reporters who cover your field.",
      "",
      "If there is anything specific you'd like to see, such as examples of our work or pricing, just reply and I'll send it over.",
      "",
      "I'll give you a call in a couple of days to answer any questions. If it's easier, reply here or call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.email_requested.again": {
    subject: "Following up on my email to {organization}",
    body: [
      "Hi {first_name},",
      "",
      "I tried calling just now to follow up on the information I sent over and missed you.",
      "",
      "Did you have a chance to look at it? I'm happy to walk you through it on a short call; just reply with a time that suits you, or call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.nurture.30": {
    subject: "Checking in from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "It's been about a month since we spoke, so I wanted to check in and see how things are going at {organization}.",
      "",
      "If press coverage is on your list for the coming months, I'd be glad to share a few ideas. You can reach me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.nurture.60": {
    subject: "A quick hello from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "I hope all is well at {organization}. I'm checking in once more in case your plans have changed since we last spoke.",
      "",
      "If you'd like to talk about getting {organization} in the news, reply here or call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.nurture.90": {
    subject: "Checking in from ProperlyPR",
    body: [
      "Hi {first_name},",
      "",
      "It's been a little while, so I wanted to check in and see what's coming up at {organization}.",
      "",
      "Whenever press coverage is a priority, I'm happy to help. Reply here or call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  // Unit 3.7c: migration 0033 inserts these five.
  "follow_up.meeting.invite": {
    subject: "Our meeting: {agreed_time}",
    body: [
      "Hi {first_name},",
      "",
      "Thank you for your time today. As agreed, we'll meet on {agreed_time}. I've sent you a calendar invite with the details.",
      "",
      "In the meeting we'll talk about what {organization} wants to achieve and how we can help get your story in front of the right press.",
      "",
      "If the time stops working for you, just reply and we'll find another. You can also call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.meeting.confirm": {
    subject: "Confirming our meeting: {agreed_time}",
    body: [
      "Hi {first_name},",
      "",
      "A quick note to confirm our meeting on {agreed_time}. The calendar invite has the details.",
      "",
      "If anything has changed, reply here or call me on {rep_phone} and we'll find a new time.",
      "",
      "Looking forward to it,",
      "{rep_name}",
      "ProperlyPR",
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
      "If you need to reach me before then, call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.missed_meeting.new_times": {
    subject: "Finding a new time for our meeting",
    body: [
      "Hi {first_name},",
      "",
      "Sorry we missed each other for our meeting. I know things come up.",
      "",
      "I'd still like to talk about getting {organization} in front of the right press. Could you reply with a day and time that work for you this week or next? I'll send a new invite.",
      "",
      "You can also call me on {rep_phone}.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
  "follow_up.missed_meeting.day3": {
    subject: "Following up on our meeting",
    body: [
      "Hi {first_name},",
      "",
      "I wanted to follow up on the meeting we missed. If a conversation about press coverage for {organization} is still of interest, I'd be glad to find a time that suits you; just reply with what works, or call me on {rep_phone}.",
      "",
      "If now isn't the right time, that's fine too. Let me know and I'll check back later.",
      "",
      "Best,",
      "{rep_name}",
      "ProperlyPR",
    ].join("\n"),
  },
};

// --- Placeholders -------------------------------------------------------------------

export const PLACEHOLDER_NAMES = ["first_name", "organization", "rep_name", "rep_phone", "agreed_time", "meeting_link"] as const;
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
  rep_name: {
    token: "{rep_name}",
    label: "Your name",
    source: "The name of the person writing the email.",
    missing: "your account has no name",
  },
  rep_phone: {
    token: "{rep_phone}",
    label: "Your phone",
    source: "The phone number the person writing has saved on Settings → Your details.",
    missing: "you haven't saved your phone number on Settings",
  },
  agreed_time: {
    token: "{agreed_time}",
    label: "Agreed time",
    source: "The lead's agreed time (the call-back or meeting time), in the lead's own time zone (Eastern when it isn't known).",
    missing: "the lead has no agreed time",
  },
  // Unit 3.7c: the CRM never has the meeting's link (the rep's calendar makes it), so this always
  // stays in the text and the step's Send waits until the rep pastes the link in its place.
  meeting_link: {
    token: "{meeting_link}",
    label: "Meeting link",
    source: "Never filled in by the CRM: the rep pastes the link from their calendar invite, and Send waits until they do.",
    missing: "the CRM doesn't have the meeting's link: paste it from your calendar invite",
  },
};

const PLACEHOLDER_PATTERN = /\{([a-z_]+)\}/g;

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
  return text.replace(PLACEHOLDER_PATTERN, (token, name: string) => {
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

/** The known placeholders still in a draft ("{rep_phone}"), in order, once each. */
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

/** The values for a lead and the person writing (the server reads them; the browser never chooses them). */
export function templateValues(input: {
  personName: string | null;
  organizationName: string | null;
  repName: string | null;
  repPhone: string | null;
  agreedTime: Date | string | null;
  zone: { zone: string; label: string } | null;
}): TemplateValues {
  return {
    first_name: firstName(input.personName),
    organization: input.organizationName?.trim() || null,
    rep_name: input.repName?.trim() || null,
    rep_phone: input.repPhone ? formatPhone(input.repPhone) : null,
    agreed_time: input.agreedTime ? formatAgreedForEmail(input.agreedTime, input.zone) : null,
    meeting_link: null,
  };
}

// --- Settings' editor -----------------------------------------------------------------

export type TemplateInputResult = { ok: true; template: TemplateText } | { ok: false; field: "subject" | "body"; error: string };

/**
 * Reads a template from Settings: a subject on one line (1 to 200 characters
 * once trimmed), a body (1 to 20,000 characters, line breaks kept), and only
 * the known placeholders (a typo such as `{frist_name}` would otherwise reach
 * a client as typed).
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
        return {
          ok: false,
          field,
          error: `${match[0]} isn't a placeholder the CRM knows. Use ${PLACEHOLDER_NAMES.map((n) => PLACEHOLDERS[n].token).join(", ")}.`,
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

// --- Your details ---------------------------------------------------------------------

export type PhoneInputResult = { ok: true; phone: string | null } | { ok: false; error: string };

/** "Your phone" on Settings: a US number (10 digits, any punctuation, an optional +1), or empty to clear it. */
export function parseRepPhone(input: unknown): PhoneInputResult {
  if (input === null || input === undefined) return { ok: true, phone: null };
  if (typeof input !== "string") return { ok: false, error: "Enter a phone number." };
  if (!input.trim()) return { ok: true, phone: null };
  const phone = normalizePhone(input);
  if (!phone) return { ok: false, error: "Enter a US phone number with its area code, like (415) 555-0100." };
  return { ok: true, phone };
}
