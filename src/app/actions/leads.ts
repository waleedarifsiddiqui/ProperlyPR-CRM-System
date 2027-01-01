"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ResolvedSelection } from "@/lib/bulk-selection";
import { parseLeadQuery } from "@/lib/lead-query";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { LeadWorkField } from "@/lib/lead-work";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskInput } from "@/lib/tasks";
import type { DecisionMakerInput } from "@/lib/contacts";
import { isExpectedError } from "@/server/errors";
import {
  addLeadNote,
  assignRep,
  claimLead,
  markLeadDoNotCall,
  selectLeadIds,
  unassignLead,
  updateLeadWork,
  type StatusChangeResult,
} from "@/server/leads";
import { changeStatusWithMeeting, type AgreedMeetingOutcome } from "@/server/meetings";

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

/**
 * `task`: unit 3.1a's "Also add a task", saved in the same transaction (or nothing is).
 * `agreedTime`: unit 3.7a-1, the time agreed with Callback requested (Eastern "YYYY-MM-DDTHH:mm");
 * unit 3.7c, the meeting time with Meeting booked.
 * `undo`: the toast's Undo putting the status back, which logs no outcome (unit 3.7e; every other
 * status change by a person logs one, note or not: done rule follow-up.md 1a).
 * Returns the lead and whether the follow-up changed (unit 3.7a-1: then the toast offers no Undo).
 * Run 4, R08: `extra.requestKey` is the outcome button's click id (the same click twice is saved
 * once, `duplicate`); `extra.email` the address asked for with Email requested or Meeting booked.
 */
export async function changeStatusAction(
  leadId: string,
  toStatus: LeadStatus,
  note?: string,
  task?: TaskInput,
  agreedTime?: string,
  undo?: boolean,
  extra?: { requestKey?: string; email?: string; decisionMaker?: DecisionMakerInput | null; doNotCallContactId?: string | null },
): Promise<ActionResult<StatusChangeResult & { meeting?: AgreedMeetingOutcome }>> {
  // Run 3 (company-calendar.md 2): Meeting booked with an agreed time also sends the calendar invite, as
  // "Book a meeting" does; any other status is the plain status change.
  return run(() =>
    changeStatusWithMeeting(leadId, toStatus, note, task, agreedTime, {
      undo: undo === true,
      requestKey: extra?.requestKey,
      email: extra?.email,
      // Unit 3.10: Not connected's "Who decides?" and Do not call's "Who asked?" (both optional).
      decisionMaker: extra?.decisionMaker ?? null,
      doNotCallContactId: extra?.doNotCallContactId ?? null,
    }),
  );
}

/** `task`: unit 3.1a's "Also add a task", saved in the same transaction (or nothing is). */
export async function addNoteAction(leadId: string, note: string, task?: TaskInput): Promise<ActionResult<LeadSummary>> {
  return run(() => addLeadNote(leadId, note, task));
}

/** Next step, due date, agreed time and work tab (admins; reps on their own and unassigned leads). */
export async function updateLeadWorkAction(
  leadId: string,
  changes: Partial<Record<LeadWorkField, string>>,
): Promise<ActionResult<{ changed: LeadWorkField[]; lead: LeadSummary }>> {
  return run(() => updateLeadWork(leadId, changes));
}

/** Status Do not call plus the sticky flag (admins; reps on their own and unassigned leads). */
export async function markDoNotCallAction(leadId: string, note?: string): Promise<ActionResult<LeadSummary>> {
  return run(() => markLeadDoNotCall(leadId, note));
}

/** "Assign to me": take an unassigned lead (any approved user). */
export async function claimLeadAction(leadId: string): Promise<ActionResult<LeadSummary>> {
  return run(() => claimLead(leadId));
}

/** "Unassign" on the record and the slide-over (admins only, unit 2.11). */
export async function unassignLeadAction(leadId: string): Promise<ActionResult<LeadSummary>> {
  return run(() => unassignLead(leadId));
}

export async function assignRepAction(
  leadIds: string[],
  repId: string | null,
): Promise<ActionResult<LeadSummary[]>> {
  return run(() => assignRep(leadIds, repId));
}

/**
 * Unit 3.17: "Select all N matching" (`count` null) or the top `count` of the
 * table's current sort. `params` is the list's query string (filters and sort,
 * as Download CSV's link has it); the server reads it with the same parser and
 * resolves it with the list's own query, visibility included. Changes nothing,
 * so the page isn't re-rendered.
 */
export async function selectLeadsAction(params: string, count: number | null): Promise<ActionResult<ResolvedSelection>> {
  try {
    if (typeof params !== "string" || params.length > 4000) return { ok: false, error: "That list couldn't be read. Reload the page." };
    if (count !== null && (typeof count !== "number" || !Number.isFinite(count))) {
      return { ok: false, error: "Type how many leads to select, from 1." };
    }
    const search = new URLSearchParams(params);
    // Run 2 (R01): Interested's list is its own query (`list=interested`, as its Download CSV link has it).
    const warm = search.get("list") === "interested";
    return { ok: true, data: await selectLeadIds(parseLeadQuery(search), count, { warm }) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Selecting leads failed", error);
    return { ok: false, error: "The leads couldn't be selected. Check your connection and try again." };
  }
}
