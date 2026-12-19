"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { LeadStatus } from "@/lib/status-values";
import { isExpectedError } from "@/server/errors";
import {
  addLeadNote,
  assignRep,
  bulkChangeLeadStatus,
  changeLeadStatus,
} from "@/server/leads";

/**
 * Server Actions for the workspace. Each one is a thin wrapper: the server
 * function it calls runs `requireUser()` and the role checks, so these are
 * safe to call from anywhere. Expected refusals (another rep's lead, a bad
 * status, an empty note) come back as `{ ok: false, error }` so the browser
 * can roll back its optimistic change and say why; redirects (signed out)
 * pass through.
 *
 * `refresh()` re-renders the current page in the same response, so the
 * person who made the change sees the server's view at once. Everyone else
 * hears about it over /api/events.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Workspace action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function changeStatusAction(
  leadId: string,
  toStatus: LeadStatus,
  note?: string,
): Promise<ActionResult<LeadSummary>> {
  return run(() => changeLeadStatus(leadId, toStatus, note));
}

export async function bulkChangeStatusAction(
  leadIds: string[],
  toStatus: LeadStatus,
): Promise<ActionResult<{ changed: LeadSummary[]; refused: { leadId: string; reason: string }[] }>> {
  return run(() => bulkChangeLeadStatus(leadIds, toStatus));
}

export async function addNoteAction(leadId: string, note: string): Promise<ActionResult<LeadSummary>> {
  return run(() => addLeadNote(leadId, note));
}

export async function assignRepAction(
  leadIds: string[],
  repId: string | null,
): Promise<ActionResult<LeadSummary[]>> {
  return run(() => assignRep(leadIds, repId));
}
