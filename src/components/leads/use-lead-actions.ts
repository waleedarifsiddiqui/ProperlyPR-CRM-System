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
import { defaultStepForOutcome } from "@/lib/default-steps";
import { REPEATABLE_OUTCOMES } from "@/lib/follow-up";
import { nextStepSentence } from "@/lib/next-step";
import { OUTCOME_BUTTONS, statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import type { TaskInput } from "@/lib/tasks";
import type { DecisionMakerInput } from "@/lib/contacts";
import { useLocalChanges } from "@/components/workspace/live";
import { requestLeadFocus } from "@/components/workspace/lead-focus";
import { useToast } from "@/components/workspace/toasts";
import { useOpenLead } from "@/components/workspace/workspace-provider";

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
  // Unit 3.26: "Open step" opens the lead's slide-over, also from the dock's outcome prompt (unit 3.25),
  // which renders above the workspace's context (`useOpenLead`).
  const openLead = useOpenLead();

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
        /** Unit 3.10 (several-contacts.md 4): Not connected's "Who decides?" answer (an existing contact, or a new one). */
        decisionMaker?: DecisionMakerInput | null;
        /** Unit 3.10 (several-contacts.md 6): the contact who asked not to be called, with Do not call. */
        doNotCallContactId?: string | null;
      } = {},
    ): Promise<LeadSummary | null> {
      const note = options.note?.trim() || undefined;
      // Unit 3.7e (done rule follow-up.md 1a): an outcome that matters to the follow-up may be logged
      // again with the status the lead already has, note or not ("No answer (again)").
      const logsAgain = !options.isUndo && REPEATABLE_OUTCOMES.has(to);
      if (lead.status === to && !note && !options.task && !logsAgain && !options.decisionMaker) return null;
      local.begin(lead.id);
      // Undo puts the status back and logs no outcome; every other change logs one (rule 1a).
      const result = await changeStatusAction(lead.id, to, note, options.task, options.agreedTime, options.isUndo === true, {
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
        ...(options.email?.trim() ? { email: options.email.trim() } : {}),
        ...(options.decisionMaker ? { decisionMaker: options.decisionMaker } : {}),
        ...(options.doNotCallContactId ? { doNotCallContactId: options.doNotCallContactId } : {}),
      });
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return null;
      }
      const { lead: saved, followUpChanged, duplicate, next, meeting } = result.data;
      // Run 3 (company-calendar.md 2): what happened to the meeting's invite with Meeting booked and a time.
      const meetingLine = meeting ? ` ${meeting.message}` : "";
      local.apply(saved);
      // R08-C: the same click reached the server twice; the first one is the one that counted (and toasted).
      if (duplicate) return saved;
      if (options.isUndo) {
        const stillDnc = saved.doNotCall && to !== "do_not_call" ? " It stays do-not-call." : "";
        toast({ message: `Moved ${lead.organizationName} back to ${statusLabel(to)}.${stillDnc}` });
        return saved;
      }
      // Unit 3.26 (done rule sales-small-fixes.md 3): what happened, then what is next ("No answer logged.
      // Next: Day 3 call, Fri 3 PM ET") with "Open step"; a success reads as one, with no warning wording.
      // Undo stays where it was offered before: a change that left the follow-up as it was (a plain status
      // change back couldn't put a started, moved or stopped follow-up back, so those have none).
      const withNote = note && options.task ? " with a note and a task" : note ? " with a note" : options.task ? " with a task" : "";
      const again = lead.status === to;
      // Unit 3.27: Interested and Not connected (under "More") read as logged outcomes too: they set a next step.
      const logged = OUTCOME_BUTTONS.includes(to) || defaultStepForOutcome(to) !== null;
      const what = again
        ? `${statusLabel(to)} logged again for ${lead.organizationName}${withNote}.`
        : logged
          ? `${statusLabel(to)} logged for ${lead.organizationName}${withNote}.`
          : `Moved ${lead.organizationName} to ${statusLabel(to)}${withNote}.`;
      // Unit 3.7a-1: the follow-up moved it on at once (Not interested goes to Nurture; a finished track to Closed for now).
      const movedOn = saved.status !== to ? ` The follow-up moved it to ${statusLabel(saved.status)}.` : "";
      const stillDnc = saved.doNotCall && to !== "do_not_call" ? " It stays do-not-call." : "";
      const nextLine = next ? ` ${nextStepSentence(next, new Date())}` : "";
      const undo =
        again || followUpChanged
          ? undefined
          : {
              label: "Undo",
              run: () =>
                startTransition(async () => {
                  await change(saved, lead.status, { isUndo: true });
                }),
            };
      const openStep = next
        ? {
            label: "Open step",
            run: () => {
              // The lead's Follow-up panel, in the slide-over (lead-focus.ts).
              requestLeadFocus(saved.id, "follow-up");
              openLead(saved.id);
            },
          }
        : undefined;
      toast({
        // Run 3: a Meeting booked whose invite did not go out says why, as a warning.
        message: `${what}${movedOn}${meetingLine}${nextLine}${stillDnc}`,
        // Unit 8.4: a result Google didn't confirm (Needs verification) warns too.
        ...(meeting?.state === "pending" || meeting?.state === "needs_verification" ? { tone: "error" as const } : {}),
        action: undo ?? openStep,
        secondAction: undo ? openStep : undefined,
      });
      return saved;
    },
    [local, toast, openLead],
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
