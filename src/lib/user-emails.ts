/**
 * Unit 3.31 (docs/done/user-emails.md): one person, several sign-in emails.
 * Pure helpers, safe in the browser. The database side is `user_emails`
 * (src/db/schema.ts) and `findUserByAnyEmail` (src/server/users.ts).
 */

/** A person as the server passes them around: the primary email, and all of them when known. */
export interface PersonEmails {
  /** The primary address (`users.email`). */
  email: string;
  /**
   * Every sign-in email, primary first (`CurrentUser.emails`, filled by
   * `getSessionState`). Absent where only the primary was loaded.
   */
  emails?: readonly string[] | null;
}

/** Emails compared as people and other systems may write them: trimmed, any case. */
export function emailKey(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/** Every sign-in email of this person, lower case, primary first, no duplicates. */
export function signInEmailsOf(person: PersonEmails): string[] {
  const all = [person.email, ...(person.emails ?? [])].map(emailKey).filter((e) => e !== "");
  return [...new Set(all)];
}

/** Whether `email` (trimmed, any case) is one of this person's sign-in emails. */
export function isOneOfTheirEmails(person: PersonEmails, email: string | null | undefined): boolean {
  const key = emailKey(email);
  return key !== "" && signInEmailsOf(person).includes(key);
}
