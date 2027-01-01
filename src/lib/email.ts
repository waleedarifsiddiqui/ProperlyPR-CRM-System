import type { StepAiDraft } from "./ai-draft";
import type { PlaceholderName } from "./email-templates";
import { SHARED_SENDER_EMAIL, SHARED_SENDER_NOT_CONNECTED, SHARED_SENDER_WHO_CONNECTS } from "./shared-sender";

/**
 * Email from the CRM (unit 2.10; docs/done/email.md): shapes, limits and
 * wording shared by the server (src/server/email.ts, src/server/gmail-connect.ts)
 * and the compose panel (src/components/email/email-composer.tsx). Pure and
 * safe in the browser.
 *
 * Since unit 2.15 (docs/done/shared-sender.md) every email goes out from the
 * one shared mailbox, hunza.k@properlypr.com (src/lib/shared-sender.ts),
 * through the Gmail API, with the permission hunza.k gives once (the
 * `gmail.send` scope); the rep who writes it is recorded on the lead's
 * timeline. The other way to email a lead is an Instantly campaign (unit
 * 2.8). Nothing in the CRM opens a mail program or a `mailto:` link.
 */

/** The Google permission to send mail as the shared mailbox (unit 2.10). */
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
/**
 * Unit 5.4 (docs/done/email-replies.md rule 1): the permission to read the
 * shared mailbox, so replies reach the lead's timeline. Read only: the CRM
 * can't delete, move, label or archive anything with it.
 */
export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** Whether a space-separated scope list (as Google returns it) includes `scope`. */
export function hasScope(scopes: string | null | undefined, scope: string): boolean {
  return (scopes ?? "").split(/\s+/).includes(scope);
}

/** Longest subject the compose panel and the server accept. */
export const SUBJECT_MAX = 200;
/** Longest body (characters). */
export const BODY_MAX = 20_000;

/** What the compose panel needs to know when it opens (`getEmailComposeInfo`). */
/** Unit 3.10: a contact the compose panel's To picker offers (contacts with an email, the primary first). */
export interface ComposeContact {
  id: string;
  /** "Jane Doe (Decision maker)". */
  label: string;
  email: string;
  isPrimary: boolean;
}

export interface ComposeInfo {
  leadId: string;
  organizationName: string;
  /**
   * Unit 3.10 (done rule several-contacts.md 3): the contact To is (the
   * primary by default; null for a reply, the dock's typed address, or a
   * lead with no contact), and every contact of the lead with an email,
   * for the To picker (shown when there are two or more).
   */
  contactId?: string | null;
  contacts?: ComposeContact[];
  /** The contact's name, if the CRM has one. */
  toName: string | null;
  /** The lead's working email: the only address the CRM sends to. */
  toEmail: string;
  /** Unit 2.15: always the shared sender, since unit 3.23 "Hunza Khan" and hunza.k@properlypr.com, whoever writes. */
  fromName: string | null;
  fromEmail: string;
  /**
   * Unit 3.23 (done rule sender-identity.md 2): Hunza Khan's signature as the
   * server will append it under the message on Send (filled in from
   * Settings), shown read-only under the message. Not sent back: the server
   * reads it again when it sends.
   */
  signature: string;
  /** Whether the shared mailbox is connected (nobody can send while it isn't). */
  connected: boolean;
  /** Whether this person may connect it (only someone signed in as hunza.k@properlypr.com). */
  canConnect: boolean;
  /** Why the server won't send to this lead right now (do not call, do not email, ...), or null. */
  blocked: string | null;
  /**
   * Unit 5.4: answering an email the lead sent to the shared mailbox ("Reply"
   * on its timeline row): To is that email's sender, and the send goes into
   * the same Gmail thread.
   */
  reply?: { receivedId: string; subject: string } | null;
  /**
   * Unit 3.7a-2 (done rule follow-up.md 7): opened from a follow-up step
   * that sends an email ("Email from template"): the step and the draft to
   * start from. Null when the step can't be used (`stepNotice` says why).
   */
  step?: StepComposeInfo | null;
  /** Unit 3.7a-2: opened for a step that is done, cancelled or someone else's: why the email isn't tied to it. */
  stepNotice?: string | null;
  /**
   * Unit 3.7a-2: opened without a step (the record's Email, the dock) on a
   * lead whose open follow-up step is an email this person may send: the
   * panel offers that step's template, or (unit 3.7b, `aiDraft`) its AI
   * draft when one is ready.
   */
  stepOffer?: { taskId: string; title: string; aiDraft: boolean } | null;
}

/** Unit 3.7a-2: a compose opened from a follow-up step. */
export interface StepComposeInfo {
  taskId: string;
  /** The step's task title, "Email requested: Send the email within 15 min". */
  title: string;
  /**
   * Where the text the panel starts with came from. "template": the step's
   * template (Settings). "ai_draft" (units 3.7b and 3.7b-2, done rules
   * follow-up.md 9 and 9a): the email the CRM drafted, from the call's
   * JustCall transcript for Email requested's first email, from the lead's
   * transcripts, emails and replies for the other four.
   */
  source: "template" | "ai_draft";
  /** The template's name on Settings ("The email they asked for"). */
  templateName: string;
  subject: string;
  body: string;
  /** Placeholders the CRM had no value for, left in the text for the rep to replace. */
  missing: PlaceholderName[];
  /**
   * Unit 3.7b: with an AI draft, the step's template filled in as usual, so
   * the rep can discard the draft and start from the template instead.
   */
  template?: { subject: string; body: string; missing: PlaceholderName[] } | null;
  /**
   * Units 3.7b and 3.7b-2: on any of the five email steps, the AI draft
   * (when `ready`) or why the email starts from the template (no transcript
   * yet, no call, drafted the day before it's due, drafting, failed, AI
   * drafting not set up), in words.
   */
  ai?: StepAiDraft | null;
}

/**
 * Unit 3.7b: which text a step's compose panel holds when it comes back from
 * the trip to Google with the person's kept draft (`kept`, as saved in the
 * tab; anything else reads as the template): the AI draft only while the
 * step still has one, so the strip names it and offers the other text.
 */
export function keptStepText(kept: unknown, source: StepComposeInfo["source"] | undefined): StepComposeInfo["source"] {
  return kept === "ai_draft" && source === "ai_draft" ? "ai_draft" : "template";
}

/** Why a send didn't happen, for the compose panel. */
export type SendRefusal =
  /** The shared mailbox isn't connected: nobody can send until hunza.k connects it. */
  | "connect"
  /** Its permission stopped working (revoked, expired) and was forgotten: hunza.k connects it again. */
  | "reconnect"
  /** Anything else: the message says what. */
  | "error";

export interface EmailSent {
  /** ISO instant. */
  sentAt: string;
  subject: string;
  toEmail: string;
  fromEmail: string;
  /**
   * Unit 3.7a-2: sent from a follow-up step. `completed`: the step was marked
   * done with the email; otherwise `note` says why not (unticked, or the step
   * was no longer open or the person's to complete).
   */
  step?: { title: string; completed: boolean; note: string | null } | null;
}

export type SendEmailResult =
  | { ok: true; data: EmailSent }
  | { ok: false; error: string; refusal: SendRefusal };

/** The shared mailbox as Settings shows it to everyone (unit 2.15). */
export interface SharedMailboxView {
  connected: boolean;
  /** The address every email goes from (hunza.k@properlypr.com). */
  email: string;
  /** The whole From line, `Hunza Khan <hunza.k@properlypr.com>` (unit 3.23). */
  from: string;
  /** ISO instant, or null when not connected. */
  connectedAt: string | null;
  /** ISO instant of the last email sent through it. */
  lastSentAt: string | null;
  /** Whether the viewer may connect and disconnect it (signed in as hunza.k@properlypr.com). */
  canConnect: boolean;
  /** Unit 5.4: whether replies are being read from it, and when it was last checked. */
  reading: InboxReadView;
}

/**
 * Unit 5.4 (docs/done/email-replies.md rules 1, 2 and 7): reading replies
 * from the shared mailbox, as Settings shows it.
 * - `on`: connected with the read permission; the inbox is checked every minute.
 * - `needs_reconnect`: connected before reading existed (or the read box was
 *   unticked): sending works, reading doesn't until hunza.k connects again.
 * - `lost`: Google refused the read permission; polling stopped (sending is unaffected).
 * - `off`: not connected, or Google isn't set up on this server.
 */
export interface InboxReadView {
  state: "on" | "needs_reconnect" | "lost" | "off";
  /** ISO instant of the last check (successful or not). */
  lastCheckedAt: string | null;
  /** ISO instant of the last check that read the inbox without an error. */
  lastSuccessAt: string | null;
  /** The last check's error, in words, or null. */
  lastError: string | null;
}

/** Rule 1: Settings' line while the connection can send but not read. */
export const READ_NEEDS_RECONNECT = `Reading replies needs ${SHARED_SENDER_EMAIL} to connect again`;

/** Rule 3: the compose panel's and Settings' line while nobody can send. */
export const NOT_CONNECTED_MESSAGE = `${SHARED_SENDER_NOT_CONNECTED}, so nobody can send email from the CRM. ${SHARED_SENDER_WHO_CONNECTS}`;

/** A draft as the person typed it. */
export interface EmailDraft {
  subject: string;
  body: string;
}

/**
 * The draft as it will be sent: subject on one line (line breaks become
 * spaces), body with its line breaks; both trimmed. Returns the reason it
 * can't be sent, or the clean draft.
 */
export function checkDraft(draft: { subject?: unknown; body?: unknown }): { ok: true; draft: EmailDraft } | { ok: false; error: string } {
  const subject = typeof draft.subject === "string" ? draft.subject.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim() : "";
  const body = typeof draft.body === "string" ? draft.body.replace(/\r\n?/g, "\n").replace(/\s+$/, "").replace(/^\s*\n/, "") : "";
  if (!subject) return { ok: false, error: "Add a subject." };
  if (subject.length > SUBJECT_MAX) return { ok: false, error: `Subjects can be up to ${SUBJECT_MAX} characters.` };
  if (!body.trim()) return { ok: false, error: "Write the email first." };
  if (body.length > BODY_MAX) return { ok: false, error: `Emails can be up to ${BODY_MAX.toLocaleString("en-US")} characters.` };
  return { ok: true, draft: { subject, body } };
}

/**
 * The `email_sent` timeline row's note: the subject on the first line, then
 * the addresses. The timeline shows "Email sent by Sehar: “Subject”".
 */
export function emailSentNote(subject: string, fromEmail: string, toEmail: string): string {
  return `${subject}\nFrom ${fromEmail} to ${toEmail}`;
}

/** Splits an `email_sent` note back into the subject and the rest. */
export function parseEmailSentNote(note: string | null): { subject: string; rest: string | null } {
  const [first, ...rest] = (note ?? "").split("\n");
  return { subject: first?.trim() || "(no subject)", rest: rest.join("\n").trim() || null };
}

/**
 * What `/api/gmail/connect`'s return trip says (the `GMAIL_RESULT_COOKIE`
 * cookie, set on the way back to the page the person left), and what the
 * compose panel shows for it.
 */
export const GMAIL_CONNECT_RESULTS = {
  connected: `${SHARED_SENDER_EMAIL} is connected: every email from the CRM goes out from it, and replies to it show on the leads.`,
  connected_no_read: `${SHARED_SENDER_EMAIL} is connected for sending, but Google didn't give the CRM permission to read it, so replies won't show in the CRM. Connect again and leave “View your email messages and settings” ticked.`,
  denied: `Google wasn't given permission, so ${SHARED_SENDER_EMAIL} is still not connected. Connect again when you're ready.`,
  wrong_account: `That wasn't ${SHARED_SENDER_EMAIL}. The CRM only sends from ${SHARED_SENDER_EMAIL}: connect again and choose that account on Google's screen. Nothing was stored.`,
  not_allowed: `Only ${SHARED_SENDER_EMAIL} can connect the CRM's mailbox, signed in to the CRM as that account. Nothing was stored.`,
  no_send_scope:
    "Google didn't give the CRM permission to send email. Connect again and leave “Send email on your behalf” ticked.",
  no_refresh:
    "Google didn't give the CRM lasting permission. Connect again; if it keeps happening, remove the CRM at myaccount.google.com/permissions first.",
  expired: "That took too long or was started in another tab. Connect again.",
  not_configured: "Sending from Gmail isn't set up on this server. Ask an admin.",
  failed: "Connecting Google didn't finish. Try again in a moment.",
} as const;

export type GmailConnectResult = keyof typeof GMAIL_CONNECT_RESULTS;

export function isGmailConnectResult(value: unknown): value is GmailConnectResult {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(GMAIL_CONNECT_RESULTS, value);
}

/**
 * The cookie that carries the result of the connect trip back to the page
 * (readable by the page, two minutes, no secret in it). A cookie rather than
 * a query parameter, so the page's address is exactly the one the person
 * left and nothing has to be taken out of it afterwards.
 */
export const GMAIL_RESULT_COOKIE = "ppcrm.gmail-result";
export const GMAIL_RESULT_MAX_AGE_S = 120;

/** The result in a `document.cookie` string, if there is one. */
export function readConnectResult(cookieHeader: string): GmailConnectResult | null {
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === GMAIL_RESULT_COOKIE) {
      const value = decodeURIComponent(rest.join("="));
      return isGmailConnectResult(value) ? value : null;
    }
  }
  return null;
}

/**
 * Where the connect trip may return: a path on this site (never another
 * site, never an API route). Anything else returns to Today.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== "string") return "/today";
  const path = value.trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\") || path.length > 2000) return "/today";
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return "/today";
  if (path === "/api" || path.startsWith("/api/") || path.startsWith("/auth/")) return "/today";
  return path;
}
