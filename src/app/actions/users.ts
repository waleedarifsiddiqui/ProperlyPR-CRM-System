"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { AdminUserRow, UserRole } from "@/lib/user-types";
import { isExpectedError } from "@/server/errors";
import {
  addUser,
  approveUser,
  changeUserRole,
  disableUser,
  enableUser,
  rejectUser,
  removeUser,
  setCanAssignReps,
} from "@/server/user-admin";

/**
 * Server Actions for Settings → Users. Thin wrappers: each server function
 * runs `requireAdmin()` and the safety rails itself, so these are safe to
 * call from anywhere. Refusals come back as `{ ok: false, error }` for the
 * page to show; redirects (signed out, disabled) pass through. `refresh()`
 * re-renders the page in the same response; other admins hear about the
 * change over /api/events.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("User management action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function approveUserAction(userId: string, role: UserRole): Promise<ActionResult<AdminUserRow>> {
  return run(() => approveUser(userId, role));
}

export async function rejectUserAction(userId: string, reason: string): Promise<ActionResult<AdminUserRow>> {
  return run(() => rejectUser(userId, reason));
}

export async function changeRoleAction(userId: string, role: UserRole): Promise<ActionResult<AdminUserRow>> {
  return run(() => changeUserRole(userId, role));
}

export async function setCanAssignRepsAction(userId: string, allowed: boolean): Promise<ActionResult<AdminUserRow>> {
  return run(() => setCanAssignReps(userId, allowed));
}

export async function disableUserAction(userId: string, reason: string): Promise<ActionResult<AdminUserRow>> {
  return run(() => disableUser(userId, reason));
}

export async function enableUserAction(userId: string): Promise<ActionResult<AdminUserRow>> {
  return run(() => enableUser(userId));
}

export async function removeUserAction(userId: string): Promise<ActionResult<{ id: string; email: string }>> {
  return run(() => removeUser(userId));
}

export async function addUserAction(email: string, role: UserRole): Promise<ActionResult<AdminUserRow>> {
  return run(() => addUser(email, role));
}
