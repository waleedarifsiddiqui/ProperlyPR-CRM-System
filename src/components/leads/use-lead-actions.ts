"use client";

import { startTransition, useCallback } from "react";
import {
  addNoteAction,
  assignRepAction,
  changeStatusAction,
  claimLeadAction,
  markDoNotCallAction,
  unassignLeadAction,
  updateLeadWorkAction,
} from "@/app/actions/leads";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { LeadWorkField } from "@/lib/lead-work";
import { REPEATABLE_OUTCOMES } from "@/lib/follow-up";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskInput } from "@/lib/tasks";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

type LeadRef = Pick<LeadSummary, "id" | "organizationName" | "status">;

/**
 * Status changes, notes, working-field edits, "Mark do not call" and "Assign
 * to me" from this tab, with the toast that names what happened and offers Undo. Callers run
 * these inside `startTransition` with their own `useOptimistic` overlay; a
 * failed change resolves to null, the transition ends and the overlay rolls
 * back.
 */
export function useLeadActions() {
  const toast = useToast();
  const local = useLocalChanges();

  const changeStatus = useCallback(
    async function change(
      lead: LeadRef,
      to: LeadStatus,
      options: {
        note?: string;
        isUndo?: boolean;
        task?: TaskInput;
        agreedTime?: string;
        /** Run 4, R08-C: the outcome button's click id; the server saves one click once. */
        requestKey?: string;
        /** R08: the address given with Email requested or Meeting booked (becomes the working email). */
        email?: string;
      } = {},
    ): Promise<LeadSummary | null> {
      const note = options.note?.trim() || undefined;
      // Unit 3.7e (done rule follow-up.md 1a): an outcome that matters to the follow-up may be logged
      // again with the status the lead already has, note or not ("No answer (again)").
      const logsAgain = !options.isUndo && REPEATABLE_OUTCOMES.has(to);
      if (lead.status === to && !note && !options.task && !logsAgain) return null;
      local.begin(lead.id);
      // Undo puts the status back and logs no outcome; every other change logs one (rule 1a).
      const result = await changeStatusAction(lead.id, to, note, options.task, options.agreedTime, options.isUndo === true, {
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
        ...(options.email?.trim() ? { email: options.email.trim() } : {}),
      });
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      const { lead: saved, followUpChanged, duplicate, meeting } = result.data;
      // Run 3 (company-calendar.md 2): what happened to the meeting's invite with Meeting booked and a time.
      const meetingLine = meeting ? ` ${meeting.message}` : "";
      local.apply(saved);
      // R08-C: the same click reached the server twice; the first one is the one that counted (and toasted).
      if (duplicate) return saved;
      if (lead.status === to && !options.isUndo) {
        // Unit 3.7a-1: an outcome logged again ("No answer" on the Day 3 call); nothing to undo on the status.
        toast({ message: `Logged ${statusLabel(to)} again on ${lead.organizationName}.${meetingLine}`, ...(meeting?.state === "pending" ? { tone: "error" as const } : {}) });
        return saved;
      }
      const stillDnc = saved.doNotCall && to !== "do_not_call" ? " It stays do-not-call." : "";
      // Unit 3.7a-1: the follow-up moved it on at once (Not interested goes to Nurture).
      const movedOn = !options.isUndo && saved.status !== to ? ` The follow-up moved it to ${statusLabel(saved.status)}.` : "";
      // Unit 3.7a-1: a change that started, moved, replaced or stopped the follow-up has no Undo
      // (a plain status change back couldn't put the follow-up back); the rep logs the right outcome instead.
      const noUndo = followUpChanged ? " The follow-up changed, so there is no Undo: log the right outcome to correct it." : "";
      const withNote = note && options.task ? " with a note and a task" : note ? " with a note" : options.task ? " with a task" : "";
      toast({
        message: options.isUndo
          ? `Moved ${lead.organizationName} back to ${statusLabel(to)}.${stillDnc}`
          : `Moved ${lead.organizationName} to ${statusLabel(to)}${withNote}.${movedOn}${stillDnc}${meetingLine}${noUndo}`,
        ...(meeting?.state === "pending" ? { tone: "error" as const } : {}),
        action:
          options.isUndo || followUpChanged
            ? undefined
            : {
                label: "Undo",
                run: () =>
                  startTransition(async () => {
                    await change(saved, lead.status, { isUndo: true });
                  }),
              },
      });
      return saved;
    },
    [local, toast],
  );

  const addNote = useCallback(
    async (lead: LeadRef, note: string, task?: TaskInput): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await addNoteAction(lead.id, note, task);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({ message: task ? `Added a note and a task to ${lead.organizationName}.` : `Added a note to ${lead.organizationName}.` });
      return result.data;
    },
    [local, toast],
  );

  /**
   * Status Do not call plus the sticky flag. Undo puts the status back and
   * keeps the flag, and its toast says so.
   */
  const markDoNotCall = useCallback(
    async (lead: LeadRef, note?: string): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await markDoNotCallAction(lead.id, note?.trim() || undefined);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({
        message: `Marked ${lead.organizationName} do not call.`,
        action: {
          label: "Undo",
          run: () =>
            startTransition(async () => {
              await changeStatus(result.data, lead.status, { isUndo: true });
            }),
        },
      });
      return result.data;
    },
    [local, toast, changeStatus],
  );

  /** Saves the changed working fields; resolves to the result so the form can show a refusal next to it. */
  const saveWork = useCallback(
    async (
      lead: LeadRef,
      changes: Partial<Record<LeadWorkField, string>>,
    ): Promise<ActionResult<{ changed: LeadWorkField[]; lead: LeadSummary }>> => {
      local.begin(lead.id);
      const result = await updateLeadWorkAction(lead.id, changes);
      if (!result.ok) return result;
      local.apply(result.data.lead);
      toast({
        message: result.data.changed.length
          ? `Saved the work details of ${lead.organizationName}.`
          : `Nothing to save: ${lead.organizationName} already had those details.`,
      });
      return result;
    },
    [local, toast],
  );

  /** "Assign to me": takes an unassigned lead for the person signed in. */
  const claim = useCallback(
    async (lead: LeadRef): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await claimLeadAction(lead.id);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      toast({ message: `${lead.organizationName} is now yours.` });
      return result.data;
    },
    [local, toast],
  );

  /**
   * "Unassign" (admins, unit 2.11): the lead and its organization lose their
   * rep. Undo gives it back to the rep it had.
   */
  const unassign = useCallback(
    async (lead: LeadRef & Pick<LeadSummary, "assignedRepId" | "assignedRepName">): Promise<LeadSummary | null> => {
      local.begin(lead.id);
      const result = await unassignLeadAction(lead.id);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      local.apply(result.data);
      const previous = lead.assignedRepId;
      toast({
        message: `Unassigned ${lead.organizationName}${lead.assignedRepName ? ` from ${lead.assignedRepName}` : ""}.`,
        action: previous
          ? {
              label: "Undo",
              run: () =>
                startTransition(async () => {
                  local.begin(lead.id);
                  const undo = await assignRepAction([lead.id], previous);
                  if (!undo.ok) {
                    toast({ message: undo.error, tone: "error" });
                    return;
                  }
                  for (const row of undo.data) local.apply(row);
                  toast({ message: `${lead.organizationName} is back with ${lead.assignedRepName ?? "its rep"}.` });
                }),
            }
          : undefined,
      });
      return result.data;
    },
    [local, toast],
  );

  return { changeStatus, addNote, markDoNotCall, saveWork, claim, unassign };
}
