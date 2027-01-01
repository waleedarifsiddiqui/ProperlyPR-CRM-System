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
  | "removed"
  // Unit 3.31: extra sign-in emails, and merging one account into another.
  | "email_added"
  | "email_removed"
  | "merged"
  // Unit 6.4: an admin made or downloaded a full export (the subject is that admin).
  | "data_export";

/** One person on the Users page. */
export interface AdminUserRow {
  id: string;
  email: string;
  /**
   * Unit 3.31: their extra sign-in emails, A–Z (`email` is the primary one).
   * Any of them signs in as this person.
   */
  extraEmails: string[];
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

/**
 * Unit 3.31: the account an email being added already belongs to, for the
 * "Merge that account into this one" confirmation.
 */
export interface MergeCandidate {
  id: string;
  name: string;
  email: string;
  extraEmails: string[];
  role: UserRole;
  status: UserStatus;
  /** What it owns, so the confirmation can say what moves. */
  owns: { leads: number; organizations: number; tasks: number; meetings: number; timeline: number };
}

/** What adding an extra email did: added it, or found it on another account (offer the merge). */
export type AddEmailResult =
  | { kind: "added"; user: AdminUserRow; email: string }
  | { kind: "taken"; email: string; other: MergeCandidate };

/** What a merge did, for the toast. */
export interface MergeOutcome {
  user: AdminUserRow;
  mergedEmail: string;
  addedEmails: string[];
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

function textOf(value: unknown): string {
  return typeof value === "string" && value ? value : "another address";
}

/** Unit 6.4: " (45 tables, 12,345 rows)" from a data_export row's details, or nothing. */
function exportCounts(details: Record<string, unknown>): string {
  const { tables, rows } = details;
  if (typeof tables !== "number" || typeof rows !== "number") return "";
  return ` (${tables} tables, ${rows.toLocaleString("en-US")} rows)`;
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
    case "email_added":
      return `${actor} let ${who} also sign in as ${textOf(details.email)}.`;
    case "email_removed":
      return `${actor} removed the sign-in email ${textOf(details.email)} from ${who}.`;
    case "merged":
      return `${actor} merged the account ${textOf(details.mergedEmail)} into ${who}.`;
    case "data_export":
      return details.step === "downloaded" ? `${actor} downloaded a full export.` : `${actor} made a full export${exportCounts(details)}.`;
  }
}
