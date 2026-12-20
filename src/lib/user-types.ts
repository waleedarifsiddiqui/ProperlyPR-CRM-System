/**
 * Shapes for Settings → Users (unit 1.3), shared by the server functions in
 * src/server/user-admin.ts and the client components. Plain JSON only.
 */

export type UserRole = "admin" | "rep";
export type UserStatus = "pending" | "approved" | "disabled";

export type UserEventAction =
  | "added"
  | "approved"
  | "rejected"
  | "role_changed"
  | "permission_changed"
  | "disabled"
  | "enabled"
  | "removed";

/** One person on the Users page. */
export interface AdminUserRow {
  id: string;
  email: string;
  /** The name to show: their Google name, or the part of the email before @. */
  name: string;
  image: string | null;
  role: UserRole;
  status: UserStatus;
  canAssignReps: boolean;
  /** ISO instant; null if they have never signed in (e.g. added by an admin). */
  lastSignInAt: string | null;
  /** ISO instant the row was created: a pending user's first sign-in. */
  createdAt: string;
  disabledReason: string | null;
  /** Whether this row is the admin looking at the page. */
  isYou: boolean;
  /**
   * Unit 2.10: ISO instant they let the CRM send email from their Gmail
   * (docs/done/email.md rule 5), or null when not connected.
   */
  gmailConnectedAt: string | null;
}

/** One line of the Users page history. */
export interface UserEventEntry {
  id: string;
  action: UserEventAction;
  actorName: string | null;
  subjectName: string;
  details: Record<string, unknown> | null;
  /** ISO instant. */
  at: string;
}

export interface UsersOverview {
  pending: AdminUserRow[];
  team: AdminUserRow[];
  history: UserEventEntry[];
}

export const ROLE_LABEL: Record<UserRole, string> = { admin: "Admin", rep: "Rep" };

const ROLE_WORD: Record<UserRole, string> = { admin: "an admin", rep: "a rep" };

function roleWord(value: unknown): string {
  return value === "admin" || value === "rep" ? ROLE_WORD[value] : "a team member";
}

/** "Waleed approved Sehar as a rep." Plain sentences for the history list. */
export function describeUserEvent(event: Pick<UserEventEntry, "action" | "actorName" | "subjectName" | "details">): string {
  const actor = event.actorName ?? "Someone";
  const who = event.subjectName;
  const details = event.details ?? {};
  const reason = typeof details.reason === "string" && details.reason ? ` Reason: ${details.reason}` : "";
  switch (event.action) {
    case "added":
      return `${actor} added ${who} as ${roleWord(details.role)}.`;
    case "approved":
      return `${actor} approved ${who} as ${roleWord(details.role)}.`;
    case "rejected":
      return `${actor} turned down ${who}'s sign-up.${reason}`;
    case "role_changed":
      return `${actor} made ${who} ${roleWord(details.to)}.`;
    case "permission_changed":
      return details.canAssignReps
        ? `${actor} let ${who} assign reps.`
        : `${actor} stopped ${who} assigning reps.`;
    case "disabled":
      return `${actor} disabled ${who}.${reason}`;
    case "enabled":
      return `${actor} re-enabled ${who}.`;
    case "removed":
      return `${actor} removed ${who}.`;
  }
}
