/**
 * Safety rails for user management (Settings → Users, unit 1.3). Pure
 * functions, so every rule is unit-tested directly; src/server/user-admin.ts
 * calls them inside the transaction that makes the change, with the admin
 * rows locked, so two admins acting at once can't get around them.
 *
 * - An admin can't remove, disable or demote themselves.
 * - The last approved admin can't be removed, disabled or demoted: the CRM
 *   always keeps at least one person who can manage users.
 */

export type UserChange = "demote" | "disable" | "remove";

interface Account {
  id: string;
  role: "admin" | "rep";
  status: "pending" | "approved" | "disabled";
}

const VERB: Record<UserChange, string> = {
  demote: "change your own role",
  disable: "disable your own account",
  remove: "remove your own account",
};

const LAST_ADMIN: Record<UserChange, string> = {
  demote: "make the last admin a rep",
  disable: "disable the last admin",
  remove: "remove the last admin",
};

/**
 * Why `actor` may not make `change` to `subject`, or null when it is allowed.
 * `approvedAdmins` is the number of approved admins right now, including the
 * subject if they are one.
 */
export function refuseUserChange(
  actor: Pick<Account, "id">,
  subject: Account,
  change: UserChange,
  approvedAdmins: number,
): string | null {
  if (actor.id === subject.id) {
    return `You can't ${VERB[change]}. Ask another admin to do it.`;
  }
  const subjectIsApprovedAdmin = subject.role === "admin" && subject.status === "approved";
  if (subjectIsApprovedAdmin && approvedAdmins <= 1) {
    return `You can't ${LAST_ADMIN[change]}. Make someone else an admin first.`;
  }
  return null;
}

/** Longest reason kept for a rejection or a disable. */
export const REASON_MAX = 500;

/** A trimmed reason, or null for none. Throws a message (string) when too long. */
export function cleanReason(reason: unknown): string | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (trimmed.length > REASON_MAX) throw new RangeError(`Keep the reason under ${REASON_MAX} characters.`);
  return trimmed;
}
