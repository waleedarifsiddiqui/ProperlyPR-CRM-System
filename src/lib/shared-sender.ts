/**
 * Unit 2.15 (docs/done/shared-sender.md): every email the CRM sends goes out
 * from one shared mailbox, whoever writes it. Rule 1, the user's words:
 * "Every email that is sent out to an organization shoudl be sent from
 * "hunza.k@properlypr.com" and nothing else."
 *
 * The address is this one constant (no environment variable: "nothing
 * else"). Since unit 3.23 (docs/done/sender-identity.md rule 1, superseding
 * the "Fixed company name" choice of 2026-12-24: "have every email that is
 * sent out with hunza khan and signed with his name") the From line is
 * always `Hunza Khan <hunza.k@properlypr.com>`, whoever writes: the shared
 * mailbox's owner, never the rep's name.
 *
 * Pure and safe in the browser: the compose panel and Settings show it.
 */

import { isOneOfTheirEmails, type PersonEmails } from "./user-emails";

/** The only address the CRM sends email from. */
export const SHARED_SENDER_EMAIL = "hunza.k@properlypr.com";

/** The display name on every email the CRM sends (unit 3.23: Hunza Khan, never the rep). */
export const SHARED_SENDER_NAME = "Hunza Khan";

/** The From header, exactly as Gmail receives it. */
export const SHARED_SENDER_FROM = `${SHARED_SENDER_NAME} <${SHARED_SENDER_EMAIL}>`;

/** Whether `email` is the shared mailbox's own account (trimmed, any case). */
export function isSharedSenderAccount(email: string | null | undefined): boolean {
  return typeof email === "string" && email.trim().toLowerCase() === SHARED_SENDER_EMAIL;
}

/**
 * Unit 3.31: whether this person signs in with the shared mailbox's account,
 * as their primary email or an extra one (docs/done/user-emails.md rule 2).
 * Only they may connect or disconnect the mailbox.
 */
export function isSharedSenderPerson(person: PersonEmails): boolean {
  return isOneOfTheirEmails(person, SHARED_SENDER_EMAIL);
}

/** Rule 3's words: what everyone is told while nobody can send. */
export const SHARED_SENDER_NOT_CONNECTED = `${SHARED_SENDER_EMAIL} is not connected`;

/** Who can fix it. */
export const SHARED_SENDER_WHO_CONNECTS = `Only ${SHARED_SENDER_EMAIL} can connect it, signed in to the CRM as that account, on Settings.`;
