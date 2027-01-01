/**
 * Unit 3.3, lead assignment rules (done rules docs/done/lead-assignment.md
 * 1-5): shapes and words shared by the server (src/server/lead-rotation.ts)
 * and the screens (Settings → "Lead rotation", the Organizations list's
 * "Assign unassigned leads"). Plain JSON only.
 */

import type { UserRole, UserStatus } from "./user-types";

/** Who a timeline row by the rules names ("The assignment rules: Assigned to Sehar"). */
export const RULES_ACTOR_LABEL = "The assignment rules";

/** Who a bell notification by the rules names ("By the assignment rules · …"). */
export const RULES_NOTIFICATION_LABEL = "the assignment rules";

/** Days the rotation card and the tie-break count leads over. */
export const ROTATION_RECENT_DAYS = 30;

/** Leads "Assign unassigned leads" handles per request (each is one server action and one transaction). */
export const ASSIGN_BATCH_SIZE = 100;

/** Why a person is in the rotation or not. */
export type RotationReason =
  /** No choice saved: reps are in by default. */
  | "default_in"
  /** No choice saved: admins are out by default. */
  | "default_out"
  /** An admin put them in. */
  | "added"
  /** An admin took them out ("on leave"). */
  | "on_leave";

/** One person on the rotation card. */
export interface RotationMember {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  /** In the rotation (the admin's choice, or the default by role). */
  inRotation: boolean;
  reason: RotationReason;
  /** In the rotation and approved: the next lead may go to them. */
  receives: boolean;
  /** ISO instant the rules last gave them a lead, or null. */
  lastAssignedAt: string | null;
  /** Leads the rules gave them in the last 30 days. */
  recentCount: number;
}

export interface RotationView {
  members: RotationMember[];
  /** How many people receive leads now (in the rotation and approved). */
  receiving: number;
}

/** What "Assign unassigned leads" would do, shown before it runs. */
export interface AssignPreview {
  /** Unassigned leads outside Trash that aren't do not call or paused: the ones the rules would assign. */
  eligible: number;
  /** People who would receive them (in the rotation and approved). */
  reps: number;
  repNames: string[];
  /** Unassigned leads left alone, by why. */
  skipped: AssignSkipped;
}

export interface AssignSkipped {
  /** Do not call (outside Trash). */
  doNotCall: number;
  /** Outreach paused: their phone is a do-not-call lead's number (open Review item). */
  paused: number;
  /** In Trash. */
  trash: number;
  /** Changed while the button ran (given a rep, marked do not call, paused or moved to Trash meanwhile). */
  changed: number;
}

/** One batch of "Assign unassigned leads". */
export interface AssignBatchResult {
  /** Leads given a rep in this batch, by rep. */
  assigned: { repId: string; repName: string; count: number }[];
  /** Leads this batch looked at but left alone because they changed meanwhile. */
  changed: number;
  /** Where the next batch starts; null when this was the last. */
  next: string | null;
  /** True when nobody is in the rotation (nothing was assigned). */
  noReps: boolean;
  /** On the last batch: the unassigned leads left alone now, by why. */
  skipped: AssignSkipped | null;
}

/** "1 lead", "143 leads". */
export function leadsText(count: number): string {
  return `${count.toLocaleString("en-US")} lead${count === 1 ? "" : "s"}`;
}

/** "1 rep", "4 reps". */
export function repsText(count: number): string {
  return `${count.toLocaleString("en-US")} rep${count === 1 ? "" : "s"}`;
}

/** "Assign 143 unassigned leads to 4 reps?" (done rule lead-assignment.md 1). */
export function assignQuestion(preview: Pick<AssignPreview, "eligible" | "reps">): string {
  const n = preview.eligible;
  return `Assign ${n.toLocaleString("en-US")} unassigned lead${n === 1 ? "" : "s"} to ${repsText(preview.reps)}?`;
}

/** "3 do not call, 2 paused, 1 in Trash" (only the non-zero parts), or null. */
export function skippedText(skipped: AssignSkipped): string | null {
  const parts = [
    skipped.doNotCall ? `${skipped.doNotCall.toLocaleString("en-US")} do not call` : null,
    skipped.paused ? `${skipped.paused.toLocaleString("en-US")} paused (their phone is a do-not-call lead's number)` : null,
    skipped.trash ? `${skipped.trash.toLocaleString("en-US")} in Trash` : null,
    skipped.changed ? `${skipped.changed.toLocaleString("en-US")} changed while this ran` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** What the card says about a person's place in the rotation. */
export function rotationStateText(m: Pick<RotationMember, "inRotation" | "reason" | "status" | "role">): string {
  if (m.inRotation && m.status !== "approved") {
    return m.status === "pending" ? "In, but gets no leads until approved" : "In, but gets no leads while disabled";
  }
  // An admin put back in or added: only an admin in the rotation is worth remarking on.
  if (m.inRotation) return m.reason === "added" && m.role === "admin" ? "In (added by an admin)" : "In";
  if (m.reason === "on_leave") return "Out (on leave)";
  if (m.status === "pending") return "Out (pending approval)";
  if (m.status === "disabled") return "Out (disabled)";
  return m.role === "admin" ? "Out (admins are out unless added)" : "Out";
}
