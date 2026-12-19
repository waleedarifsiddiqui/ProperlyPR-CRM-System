/**
 * Who may see and change which lead (docs/architecture.md, "Authorization").
 * Pure rules, used by the server functions in leads.ts and by the live-update
 * stream to decide which events each person receives.
 *
 * - Admins see and change every lead, and assign reps.
 * - Reps see leads assigned to them plus unassigned ones, and work those:
 *   change the status, add notes, mark do not call, edit the organization's
 *   details and the lead's working fields (docs/decisions.md, "Permissions
 *   (decided 2026-12-19)"). A rep can never change another rep's lead.
 * - Claiming: any approved user may take an unassigned lead for themselves
 *   ("Assign to me"), without the "Can assign reps" permission.
 * - Assigning reps otherwise (reassigning a lead that has a rep, or giving a
 *   lead to someone else): admins, and reps an admin has given the "Can assign
 *   reps" permission (Settings → Users). Such a rep still only reaches the
 *   leads they can see (their own and unassigned ones).
 * - Clearing do-not-call: nobody from these rules (admins only, unit 1.7).
 */

export interface Viewer {
  id: string;
  role: "admin" | "rep";
  /** The per-user permission from Settings → Users; admins don't need it. */
  canAssignReps?: boolean;
}

export function canViewLead(viewer: Viewer, assignedRepId: string | null): boolean {
  if (viewer.role === "admin") return true;
  return assignedRepId === null || assignedRepId === viewer.id;
}

export function canEditLead(viewer: Viewer, assignedRepId: string | null): boolean {
  return canViewLead(viewer, assignedRepId);
}

/**
 * Editing an organization's details and its contact (the organization record,
 * unit 1.5): admins, and reps on their own and unassigned leads, the same
 * scope as changing the status (widened from assigned-only in unit 1.6, user
 * decision 2026-12-19).
 */
export function canEditOrganization(viewer: Viewer, assignedRepId: string | null): boolean {
  return canEditLead(viewer, assignedRepId);
}

/**
 * Editing a lead's working fields (next step, due date, agreed time, work
 * tab) and marking it do not call from the record (unit 1.6): admins, and reps
 * on their own and unassigned leads, like every other change to a lead.
 */
export function canEditLeadWork(viewer: Viewer, assignedRepId: string | null): boolean {
  return canEditLead(viewer, assignedRepId);
}

/**
 * "Assign to me" (unit 1.6): any approved user may take a lead nobody has.
 * Taking a lead from another rep, or giving one to someone else, is
 * assigning (`canAssignReps`).
 */
export function canClaimLead(viewer: Viewer, assignedRepId: string | null): boolean {
  return assignedRepId === null && Boolean(viewer.id);
}

export function canAssignReps(viewer: Viewer): boolean {
  return viewer.role === "admin" || viewer.canAssignReps === true;
}
