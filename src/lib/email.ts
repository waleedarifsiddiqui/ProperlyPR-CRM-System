/**
 * Email from the CRM (unit 2.10; docs/done/email.md): shapes, limits and
 * wording shared by the server (src/server/email.ts, src/server/gmail-connect.ts)
 * and the compose panel (src/components/email/email-composer.tsx). Pure and
 * safe in the browser.
 *
 * A rep emails a lead from their own properlypr.com Google Workspace mailbox,
 * through the Gmail API, with the permission they give once (the
 * `gmail.send` scope). The other way to email a lead is an Instantly campaign
 * (unit 2.8). Nothing in the CRM opens a mail program or a `mailto:` link.
 */

/** The one extra Google permission the CRM asks for: send mail as the person, nothing else (no reading). */
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

/** Longest subject the compose panel and the server accept. */
export const SUBJECT_MAX = 200;
/** Longest body (characters). */
export const BODY_MAX = 20_000;

/** What the compose panel needs to know when it opens (`getEmailComposeInfo`). */
export interface ComposeInfo {
  leadId: string;
  organizationName: string;
  /** The contact's name, if the CRM has one. */
  toName: string | null;
  /** The lead's working email: the only address the CRM sends to. */
  toEmail: string;
  /** The person's own name and address: always the account they signed in with. */
  fromName: string | null;
  fromEmail: string;
  /** Whether they have given the CRM permission to send from their Gmail. */
  connected: boolean;
  /** Why the server won't send to this lead right now (do not call, do not email, ...), or null. */
  blocked: string | null;
}

/** Why a send didn't happen, for the compose panel. */
export type SendRefusal =
  /** They haven't given the CRM permission yet: "Connect Google" starts it. */
  | "connect"
  /** The permission stopped working (revoked, expired): connect again. */
  | "reconnect"
  /** Anything else: the message says what. */
  | "error";

export interface EmailSent {
  /** ISO instant. */
  sentAt: string;
  subject: string;
  toEmail: string;
  fromEmail: string;
}

export type SendEmailResult =
  | { ok: true; data: EmailSent }
  | { ok: false; error: string; refusal: SendRefusal };

/** The connection as its owner sees it (Settings, and the compose panel). */
export interface GmailConnectionView {
  connected: boolean;
  /** The address it sends from (theirs). */
  email: string;
  /** ISO instant, or null when not connected. */
  connectedAt: string | null;
  /** ISO instant of the last email sent through it. */
  lastSentAt: string | null;
}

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
  connected: "Your Gmail is connected. Press Send when you're ready.",
  denied: "Google wasn't given permission, so nothing was sent. Connect again when you're ready.",
  wrong_account:
    "That wasn't the Google account you signed in to the CRM with. The CRM only sends from your own properlypr.com mailbox: connect again and choose it.",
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
