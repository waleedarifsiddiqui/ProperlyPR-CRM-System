import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { callScriptSheets, callScripts, calls, leadTracks, leads, organizations, tasks, type Call, type CallScript } from "@/db/schema";
import { CALL_MATCH_SLACK_MS } from "@/lib/call-outcome";
import {
  appliesToLabel,
  FIRST_CALL_STEP_LABEL,
  isScriptStep,
  parseCallScriptInput,
  readSnapshot,
  readTicked,
  scriptStepKey,
  sheetStepLabel,
  summarizeSheet,
  type CallScriptView,
  type ScriptAppliesTo,
  type ScriptForCall,
  type ScriptQuestion,
  type ScriptSheetSummary,
  type ScriptSnapshot,
} from "@/lib/call-scripts";
import type { TrackKind, TrackVariant } from "@/lib/follow-up";
import { isUuid } from "@/lib/lead-query";
import { audit, auditDiff } from "./audit";
import { requireAdmin, requireUser, type CurrentUser } from "./auth";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from "./errors";
import { canEditLead, canViewLead } from "./lead-access";
import type { Tx } from "./leads";

/**
 * Call scripts and talk tracks (unit 3.11; docs/done/call-scripts.md, open
 * questions 831-834; pure rules in src/lib/call-scripts.ts).
 *
 * - **Admins edit** (rule 3): list, create, edit, delete and reorder scripts
 *   on Settings. Every one of those functions calls `requireAdmin()` first,
 *   whatever the screen shows. Reps read scripts only in the dock and on the
 *   record (`getScriptForCall`).
 * - **Which script** (rule 1, `resolveScript`): the lead's active track's
 *   current step (`lead_tracks.step_index`), when that step involves a call
 *   and a script applies to it; else the default first-call script; else
 *   none. Incoming calls (`mode` "inbound") always get the default (833).
 * - **Ticks** (rule 2, `saveScriptTicks`): the person's sheet for this lead
 *   and call (the dialer's call id; none from the record), created at the
 *   first tick with a snapshot of the script and step as they were loaded
 *   when the call started (the browser sends back the script id and step it
 *   was shown, so logging an outcome mid-call, which moves the track, doesn't
 *   change which script the sheet is for). Each save stores the whole set.
 * - **Attach** (`attachScriptSheetInTx`, from JustCall's webhook under the
 *   call's row lock; and `attachSheet` after a tick, if the webhook came
 *   first): the sheet goes on the `calls` row with the same call id on the
 *   same lead, else on the lead's call whose time overlaps the sheet's
 *   (from its start less `CALL_MATCH_SLACK_MS` to its end plus the same),
 *   made by the same person or an agent the CRM doesn't know. One sheet per
 *   call. A sheet still unattached shows under the "Call started" row on
 *   the lead's timeline (`loadTimelineSheets`).
 */

/** How long a sheet ticked on the record (no call id) is picked up again by the next tick or reload. */
export const RECORD_SHEET_RESUME_MS = 2 * 60 * 60_000;
/** How far back from a sheet's start its "Call started" timeline row may be. */
const TIMELINE_SHEET_WINDOW_MS = 2 * 60 * 60_000;
/** Longest call id taken from the browser (JustCall's are ~34 characters). */
const CALL_SID_MAX = 200;

const NOT_FOUND_SCRIPT = "That script no longer exists. Reload the page to see the current scripts.";

function callSidOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= CALL_SID_MAX ? value.trim() : null;
}

function newQuestionId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

function appliesToOf(row: Pick<CallScript, "appliesTo" | "trackKind" | "stepKey">): ScriptAppliesTo {
  return row.appliesTo === "step" && row.trackKind && row.stepKey && isScriptStep(row.trackKind, row.stepKey)
    ? { kind: "step", trackKind: row.trackKind, stepKey: row.stepKey }
    : { kind: "first_call" };
}

function toView(row: CallScript): CallScriptView {
  const appliesTo = appliesToOf(row);
  return {
    id: row.id,
    name: row.name,
    appliesTo,
    appliesToLabel: appliesToLabel(appliesTo),
    opener: row.opener,
    questions: (row.questions ?? []).map((q) => ({ id: q.id, text: q.text })),
    objections: (row.objections ?? []).map((o) => ({ objection: o.objection, answer: o.answer })),
    position: row.position,
  };
}

async function loadAll(db: Database | Tx): Promise<CallScriptView[]> {
  const rows = await db.select().from(callScripts).orderBy(asc(callScripts.position), asc(callScripts.createdAt), asc(callScripts.id));
  return rows.map(toView);
}

/** A script's audited fields (batch 7 merge; done rule platform.md 7): what the admin wrote, in words. */
function auditedScript(row: CallScript): Record<string, unknown> {
  return {
    name: row.name,
    appliesTo: appliesToLabel(appliesToOf(row)),
    opener: row.opener,
    questions: (row.questions ?? []).map((q) => q.text),
    objections: (row.objections ?? []).map((o) => `${o.objection}: ${o.answer}`),
  };
}

function scriptTarget(row: Pick<CallScript, "id" | "name">) {
  return { type: "call_script" as const, id: row.id, label: row.name };
}

// --- Settings (admins) -------------------------------------------------------------

/** Every script, in the admins' order (Settings → Call scripts). */
export async function listCallScripts(): Promise<CallScriptView[]> {
  await requireAdmin();
  return loadAll(await getDb());
}

/** Postgres' unique violation (the default, or the step, already has a script). */
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return (e?.code ?? e?.cause?.code) === "23505";
}

function takenMessage(appliesTo: ScriptAppliesTo, holder: string): string {
  return appliesTo.kind === "first_call"
    ? `“${holder}” is already the default for first calls. Edit that script, or choose a follow-up step for this one.`
    : `“${holder}” already covers ${appliesToLabel(appliesTo)}. Edit that script, or choose another step.`;
}

async function assertSlotFree(db: Database | Tx, appliesTo: ScriptAppliesTo, exceptId: string | null): Promise<void> {
  const where =
    appliesTo.kind === "first_call"
      ? eq(callScripts.appliesTo, "first_call")
      : and(eq(callScripts.appliesTo, "step"), eq(callScripts.trackKind, appliesTo.trackKind), eq(callScripts.stepKey, appliesTo.stepKey));
  const [holder] = await db
    .select({ id: callScripts.id, name: callScripts.name })
    .from(callScripts)
    .where(exceptId ? and(where, sql`${callScripts.id} <> ${exceptId}`) : where)
    .limit(1);
  if (holder) throw new ConflictError(takenMessage(appliesTo, holder.name));
}

function readInput(raw: unknown, existing: ScriptQuestion[]) {
  const parsed = parseCallScriptInput(raw);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const known = new Set(existing.map((q) => q.id));
  // A question keeps its id (so sheets' ticks keep pointing at it) only if it is one of this script's.
  const questions: ScriptQuestion[] = parsed.value.questions.map((q) => ({ id: q.id && known.has(q.id) ? q.id : newQuestionId(), text: q.text }));
  const slot =
    parsed.value.appliesTo.kind === "first_call"
      ? { appliesTo: "first_call" as const, trackKind: null, stepKey: null }
      : { appliesTo: "step" as const, trackKind: parsed.value.appliesTo.trackKind, stepKey: parsed.value.appliesTo.stepKey };
  return { ...parsed.value, questions, slot };
}

/** A new script (admins), at the end of the list. */
export async function createCallScript(raw: unknown): Promise<CallScriptView> {
  const user = await requireAdmin();
  const input = readInput(raw, []);
  const db = await getDb();
  await assertSlotFree(db, input.appliesTo, null);
  try {
    // Batch 7 merge (done rule platform.md 7): the script and its audit row commit together.
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(callScripts)
        .values({
          name: input.name,
          ...input.slot,
          opener: input.opener,
          questions: input.questions,
          objections: input.objections,
          position: sql<number>`(select coalesce(max(${callScripts.position}), -1) + 1 from ${callScripts})`,
          createdById: user.id,
          updatedById: user.id,
        })
        .returning();
      await audit(tx, { actor: user, action: "call_script.created", target: scriptTarget(created), after: auditedScript(created) });
      return created;
    });
    return toView(row);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(takenMessage(input.appliesTo, "Another script"));
    throw error;
  }
}

/** Saves an edited script (admins). Sheets already saved keep the text they were shown (their snapshot). */
export async function updateCallScript(scriptId: string, raw: unknown): Promise<CallScriptView> {
  const user = await requireAdmin();
  if (typeof scriptId !== "string" || !isUuid(scriptId)) throw new NotFoundError(NOT_FOUND_SCRIPT);
  const db = await getDb();
  const [current] = await db.select().from(callScripts).where(eq(callScripts.id, scriptId)).limit(1);
  if (!current) throw new NotFoundError(NOT_FOUND_SCRIPT);
  const input = readInput(raw, current.questions ?? []);
  await assertSlotFree(db, input.appliesTo, scriptId);
  try {
    // Batch 7 merge (done rule platform.md 7): the edit and its audit row (the fields that changed) commit together.
    const row = await db.transaction(async (tx) => {
      // The row as it stands now, locked, so the audit row's "before" is exact even if another admin saved in between.
      const [before] = await tx.select().from(callScripts).where(eq(callScripts.id, scriptId)).for("update").limit(1);
      if (!before) throw new NotFoundError(NOT_FOUND_SCRIPT);
      const [updated] = await tx
        .update(callScripts)
        .set({
          name: input.name,
          ...input.slot,
          opener: input.opener,
          questions: input.questions,
          objections: input.objections,
          updatedById: user.id,
          updatedAt: new Date(),
        })
        .where(eq(callScripts.id, scriptId))
        .returning();
      if (!updated) throw new NotFoundError(NOT_FOUND_SCRIPT);
      const changes = auditDiff(auditedScript(before), auditedScript(updated));
      if (changes) await audit(tx, { actor: user, action: "call_script.edited", target: scriptTarget(updated), ...changes });
      return updated;
    });
    return toView(row);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(takenMessage(input.appliesTo, "Another script"));
    throw error;
  }
}

/** Deletes a script (admins). Sheets keep their snapshot; their `script_id` becomes null. */
export async function deleteCallScript(scriptId: string): Promise<{ id: string }> {
  const user = await requireAdmin();
  if (typeof scriptId !== "string" || !isUuid(scriptId)) throw new NotFoundError(NOT_FOUND_SCRIPT);
  const db = await getDb();
  // Batch 7 merge (done rule platform.md 7): the whole script as `before`, in the delete's transaction.
  return db.transaction(async (tx) => {
    const [gone] = await tx.delete(callScripts).where(eq(callScripts.id, scriptId)).returning();
    if (!gone) throw new NotFoundError(NOT_FOUND_SCRIPT);
    await audit(tx, { actor: user, action: "call_script.deleted", target: scriptTarget(gone), before: auditedScript(gone) });
    return { id: gone.id };
  });
}

/** Moves a script one place up or down in the list (admins); answers the whole list in its new order. */
export async function moveCallScript(scriptId: string, direction: unknown): Promise<CallScriptView[]> {
  const user = await requireAdmin();
  if (typeof scriptId !== "string" || !isUuid(scriptId)) throw new NotFoundError(NOT_FOUND_SCRIPT);
  if (direction !== "up" && direction !== "down") throw new InvalidInputError("Move a script up or down.");
  const db = await getDb();
  return db.transaction(async (tx) => {
    // Every row, locked, so two admins reordering at once wait for each other.
    const rows = await tx
      .select({ id: callScripts.id, name: callScripts.name })
      .from(callScripts)
      .orderBy(asc(callScripts.position), asc(callScripts.createdAt), asc(callScripts.id))
      .for("update");
    const at = rows.findIndex((r) => r.id === scriptId);
    if (at < 0) throw new NotFoundError(NOT_FOUND_SCRIPT);
    const to = direction === "up" ? at - 1 : at + 1;
    if (to >= 0 && to < rows.length) {
      const ids = rows.map((r) => r.id);
      [ids[at], ids[to]] = [ids[to], ids[at]];
      for (let i = 0; i < ids.length; i++) {
        await tx.update(callScripts).set({ position: i }).where(eq(callScripts.id, ids[i]));
      }
      // Batch 7 merge (done rule platform.md 7): the move, as places in the list counted from 1.
      await audit(tx, {
        actor: user,
        action: "call_script.moved",
        target: scriptTarget(rows[at]),
        before: { place: at + 1 },
        after: { place: to + 1 },
        details: { direction, swappedWith: rows[to].name },
      });
    }
    return loadAll(tx);
  });
}

// --- Which script shows (rule 1) ---------------------------------------------------

interface Resolved {
  matched: ScriptForCall["matched"];
  step: { trackKind: TrackKind; stepKey: string } | null;
  script: CallScript | null;
}

/**
 * The script for a call to the lead now. `inbound`: the default only (open
 * question 833). Otherwise the active track's current step's script if the
 * step involves a call and has one, else the default, else none.
 */
async function resolveScript(db: Database, leadId: string, inbound: boolean): Promise<Resolved> {
  let step: { trackKind: TrackKind; stepKey: string } | null = null;
  if (!inbound) {
    const [track] = await db
      .select({ kind: leadTracks.kind, variant: leadTracks.variant, stepIndex: leadTracks.stepIndex })
      .from(leadTracks)
      .where(and(eq(leadTracks.leadId, leadId), eq(leadTracks.status, "active")))
      .limit(1);
    const key = track ? scriptStepKey(track.kind, track.variant as TrackVariant, track.stepIndex) : null;
    if (track && key !== null) step = { trackKind: track.kind, stepKey: key };
  }
  if (step) {
    const [own] = await db
      .select()
      .from(callScripts)
      .where(and(eq(callScripts.appliesTo, "step"), eq(callScripts.trackKind, step.trackKind), eq(callScripts.stepKey, step.stepKey)))
      .limit(1);
    if (own) return { matched: "step", step, script: own };
  }
  const [fallback] = await db.select().from(callScripts).where(eq(callScripts.appliesTo, "first_call")).limit(1);
  return fallback ? { matched: "default", step: null, script: fallback } : { matched: "none", step, script: null };
}

/**
 * Unit 4.6 (call scoring): the script that would have shown for a call to the
 * lead that started at `at`, for a call with no tick sheet. The same choice
 * as `resolveScript`, with the track step that was open then instead of now
 * (an outcome logged after the call moves the track on): the newest track
 * step (a task with a track) on the lead created by `at` (plus the 2-minute
 * slack) and not done or cancelled before it. An incoming call gets the
 * default only (open question 833). Read-only.
 */
export async function scriptForCallAt(
  db: Database | Tx,
  input: { leadId: string; at: Date; inbound: boolean },
): Promise<{ script: CallScript; stepLabel: string } | null> {
  let step: { trackKind: TrackKind; stepKey: string } | null = null;
  if (!input.inbound) {
    const latest = new Date(input.at.getTime() + CALL_MATCH_SLACK_MS);
    const earliest = new Date(input.at.getTime() - CALL_MATCH_SLACK_MS);
    const [open] = await db
      .select({ kind: leadTracks.kind, variant: leadTracks.variant, stepIndex: tasks.trackStep })
      .from(tasks)
      .innerJoin(leadTracks, eq(tasks.trackId, leadTracks.id))
      .where(
        and(
          eq(tasks.leadId, input.leadId),
          lte(tasks.createdAt, latest),
          or(
            eq(tasks.status, "open"),
            and(eq(tasks.status, "done"), gte(tasks.completedAt, earliest)),
            and(eq(tasks.status, "cancelled"), gte(tasks.cancelledAt, earliest)),
          ),
        ),
      )
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(1);
    const key = open && open.stepIndex !== null ? scriptStepKey(open.kind, open.variant as TrackVariant, open.stepIndex) : null;
    if (open && key !== null) step = { trackKind: open.kind, stepKey: key };
  }
  if (step) {
    const [own] = await db
      .select()
      .from(callScripts)
      .where(and(eq(callScripts.appliesTo, "step"), eq(callScripts.trackKind, step.trackKind), eq(callScripts.stepKey, step.stepKey)))
      .limit(1);
    if (own) return { script: own, stepLabel: sheetStepLabel(step) };
  }
  const [fallback] = await db.select().from(callScripts).where(eq(callScripts.appliesTo, "first_call")).limit(1);
  return fallback ? { script: fallback, stepLabel: FIRST_CALL_STEP_LABEL } : null;
}

/** The lead, outside Trash, that the person may see; else NotFoundError. */
async function visibleLead(
  db: Database,
  user: CurrentUser,
  leadId: unknown,
): Promise<{ id: string; assignedRepId: string | null; organizationName: string }> {
  if (typeof leadId !== "string" || !isUuid(leadId)) throw new NotFoundError();
  const [lead] = await db
    .select({ id: leads.id, assignedRepId: leads.assignedRepId, organizationName: organizations.name })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt), isNull(organizations.deletedAt)))
    .limit(1);
  if (!lead || !canViewLead(user, lead.assignedRepId)) throw new NotFoundError();
  return lead;
}

/** The person's sheet for this call: by call id; without one, their newest unattached sheet ticked on the record lately. */
async function findSheet(db: Database | Tx, userId: string, leadId: string, callSid: string | null) {
  const base = and(eq(callScriptSheets.leadId, leadId), eq(callScriptSheets.userId, userId));
  const [sheet] = callSid
    ? await db
        .select()
        .from(callScriptSheets)
        .where(and(base, eq(callScriptSheets.callSid, callSid)))
        .orderBy(desc(callScriptSheets.startedAt))
        .limit(1)
    : await db
        .select()
        .from(callScriptSheets)
        .where(
          and(
            base,
            isNull(callScriptSheets.callSid),
            isNull(callScriptSheets.callId),
            gte(callScriptSheets.updatedAt, new Date(Date.now() - RECORD_SHEET_RESUME_MS)),
          ),
        )
        .orderBy(desc(callScriptSheets.updatedAt))
        .limit(1);
  return sheet ?? null;
}

/**
 * GET /api/dock/script: the script to show beside a call to the lead (the
 * dock, when the call rings) or on the record's "Script" disclosure, and the
 * person's sheet for this call if one exists (its snapshot's questions are
 * shown then, so a reload mid-call shows what was ticked).
 */
export async function getScriptForCall(input: { leadId: unknown; sid?: unknown; mode?: unknown; from?: unknown }): Promise<ScriptForCall> {
  const user = await requireUser();
  const db = await getDb();
  const lead = await visibleLead(db, user, input.leadId);
  const inbound = input.mode === "inbound";
  const resolved = await resolveScript(db, lead.id, inbound);
  const sid = callSidOf(input.sid);
  // The dock on a call the dialer gave no id starts its own sheet: it never picks up one ticked on the record.
  const sheetRow = sid || input.from !== "dock" ? await findSheet(db, user.id, lead.id, sid) : null;
  const script = resolved.script;
  return {
    leadId: lead.id,
    matched: resolved.matched,
    step: resolved.matched === "step" ? resolved.step : null,
    stepLabel: resolved.matched === "step" ? sheetStepLabel(resolved.step) : resolved.matched === "default" ? FIRST_CALL_STEP_LABEL : null,
    script: script
      ? {
          id: script.id,
          name: script.name,
          opener: script.opener,
          questions: (script.questions ?? []).map((q) => ({ id: q.id, text: q.text })),
          objections: (script.objections ?? []).map((o) => ({ objection: o.objection, answer: o.answer })),
        }
      : null,
    sheet: sheetRow
      ? { id: sheetRow.id, ticked: readTicked(sheetRow.ticked), snapshot: readSnapshot(sheetRow.scriptSnapshot), attached: sheetRow.callId !== null }
      : null,
    adminNote: !script && user.role === "admin" ? "No script for this step" : null,
    canTick: canEditLead(user, lead.assignedRepId),
  };
}

export interface SaveTicksInput {
  leadId: string;
  /** The dialer's call id (the dock); null from the record. */
  callSid?: string | null;
  /** Where the ticks come from: the dock never resumes a sheet ticked on the record (a call with no id). */
  from?: "dock" | "record";
  /** The sheet this screen already saved to (after its first tick). */
  sheetId?: string | null;
  /** The script and step shown when the call started (for the snapshot at the first tick). */
  scriptId: string;
  step?: { trackKind: string; stepKey: string } | null;
  ticked: string[];
}

export interface SavedTicks {
  sheetId: string;
  ticked: string[];
  /** The call the sheet is on, once JustCall has reported it. */
  attached: boolean;
}

/**
 * Saves the person's ticks for a call (rule 2). Refused for a lead they may
 * not edit (`ForbiddenError`) or see (`NotFoundError`). The sheet is the one
 * this screen already saved to (`sheetId`, the person's own on this lead),
 * else theirs for this call (`findSheet`), else a new one with a snapshot of
 * the script as it is now, for the step the screen was shown. Ticks are
 * question ids of the sheet's snapshot; anything else is dropped. Then, if
 * JustCall has already reported the call, the sheet is attached to it.
 */
export async function saveScriptTicks(raw: SaveTicksInput): Promise<SavedTicks> {
  const user = await requireUser();
  const db = await getDb();
  const lead = await visibleLead(db, user, raw?.leadId);
  if (!canEditLead(user, lead.assignedRepId)) throw new ForbiddenError("This lead belongs to another rep.");
  if (!Array.isArray(raw.ticked) || raw.ticked.length > 100) throw new InvalidInputError("Those ticks couldn't be read. Reload and try again.");
  const callSid = callSidOf(raw.callSid);

  let sheet =
    typeof raw.sheetId === "string" && isUuid(raw.sheetId)
      ? ((
          await db
            .select()
            .from(callScriptSheets)
            .where(and(eq(callScriptSheets.id, raw.sheetId), eq(callScriptSheets.leadId, lead.id), eq(callScriptSheets.userId, user.id)))
            .limit(1)
        )[0] ?? null)
      : null;
  if (!sheet && (callSid || raw.from !== "dock")) sheet = await findSheet(db, user.id, lead.id, callSid);

  let snapshot: ScriptSnapshot;
  const now = new Date();
  if (sheet) {
    snapshot = readSnapshot(sheet.scriptSnapshot);
  } else {
    if (typeof raw.scriptId !== "string" || !isUuid(raw.scriptId)) throw new NotFoundError(NOT_FOUND_SCRIPT);
    const [script] = await db.select().from(callScripts).where(eq(callScripts.id, raw.scriptId)).limit(1);
    if (!script) throw new NotFoundError("That script was deleted. Reload to see the current one.");
    const step = raw.step && isScriptStep(raw.step.trackKind, raw.step.stepKey) ? { trackKind: raw.step.trackKind, stepKey: raw.step.stepKey } : null;
    snapshot = {
      scriptName: script.name,
      stepLabel: sheetStepLabel(step),
      questions: (script.questions ?? []).map((q) => ({ id: q.id, text: q.text })),
    };
    [sheet] = await db
      .insert(callScriptSheets)
      .values({ leadId: lead.id, userId: user.id, callSid, scriptId: script.id, scriptSnapshot: snapshot, ticked: [], startedAt: now })
      .returning();
  }

  const known = new Set(snapshot.questions.map((q) => q.id));
  const ticked = [...new Set(raw.ticked.filter((t): t is string => typeof t === "string" && known.has(t)))];
  const sheetId = sheet.id;
  // Batch 7 merge (done rule platform.md 7): a save that changed the ticks is one audit row, with the
  // questions asked before and after (their text as the rep saw it), in the save's transaction.
  const [saved] = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ ticked: callScriptSheets.ticked })
      .from(callScriptSheets)
      .where(eq(callScriptSheets.id, sheetId))
      .for("update")
      .limit(1);
    const rows = await tx
      .update(callScriptSheets)
      .set({ ticked, updatedAt: now })
      .where(eq(callScriptSheets.id, sheetId))
      .returning({ callId: callScriptSheets.callId });
    const was = readTicked(before?.ticked ?? []);
    if (was.length !== ticked.length || was.some((id) => !ticked.includes(id))) {
      const asked = (ids: readonly string[]) => snapshot.questions.filter((q) => ids.includes(q.id)).map((q) => q.text);
      await audit(tx, {
        actor: user,
        action: "call.script_ticks_saved",
        target: { type: "lead", id: lead.id, label: lead.organizationName },
        before: { asked: asked(was) },
        after: { asked: asked(ticked) },
        details: {
          sheetId,
          script: snapshot.scriptName,
          step: snapshot.stepLabel,
          questions: snapshot.questions.length,
          callId: rows[0]?.callId ?? null,
          callSid,
        },
      });
    }
    return rows;
  });
  const attached = saved?.callId ? true : await attachSheet(db, sheet.id);
  return { sheetId: sheet.id, ticked, attached };
}

// --- Attaching a sheet to its call ----------------------------------------------------

type SheetRow = typeof callScriptSheets.$inferSelect;

/**
 * The sheet-first case: the webhook already stored the call. Locks the call
 * first (the webhook's order: the call's row, then anything else), then
 * attaches the sheet if it and the call are both still free. A transaction
 * of its own, after the tick was saved, so a tick never holds the sheet's row
 * while waiting for the call's (the webhook holds the call's, then writes the sheet).
 */
async function attachSheet(db: Database, sheetId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [sheet] = await tx.select().from(callScriptSheets).where(eq(callScriptSheets.id, sheetId)).limit(1);
    if (!sheet || sheet.callId) return Boolean(sheet?.callId);
    const call = await callForSheet(tx, sheet);
    if (!call) return false;
    const [locked] = await tx.select({ id: calls.id, leadId: calls.leadId }).from(calls).where(eq(calls.id, call)).for("update").limit(1);
    if (!locked || locked.leadId !== sheet.leadId) return false;
    const [taken] = await tx.select({ id: callScriptSheets.id }).from(callScriptSheets).where(eq(callScriptSheets.callId, call)).limit(1);
    if (taken) return false;
    const done = await tx
      .update(callScriptSheets)
      .set({ callId: call, updatedAt: new Date() })
      .where(and(eq(callScriptSheets.id, sheet.id), isNull(callScriptSheets.callId)))
      .returning({ id: callScriptSheets.id });
    return done.length > 0;
  });
}

/** No other sheet is on this call yet. */
const callHasNoSheet = sql`not exists (select 1 from ${callScriptSheets} s2 where s2.call_id = ${calls.id})`;

/** The stored call a sheet belongs to: same call id on the lead, else the lead's call whose time overlaps the sheet's. */
async function callForSheet(tx: Tx, sheet: SheetRow): Promise<string | null> {
  if (sheet.callSid) {
    const [bySid] = await tx
      .select({ id: calls.id })
      .from(calls)
      .where(and(eq(calls.leadId, sheet.leadId), eq(calls.callSid, sheet.callSid), callHasNoSheet))
      .limit(1);
    if (bySid) return bySid.id;
  }
  const from = new Date(sheet.startedAt.getTime() - CALL_MATCH_SLACK_MS);
  const to = new Date(sheet.updatedAt.getTime() + CALL_MATCH_SLACK_MS);
  const [byTime] = await tx
    .select({ id: calls.id })
    .from(calls)
    .where(
      and(
        eq(calls.leadId, sheet.leadId),
        eq(calls.missed, false),
        or(eq(calls.agentUserId, sheet.userId), isNull(calls.agentUserId)),
        sql`${calls.startedAt} is not null`,
        // The call (start to end) and the sheet (first to last tick) overlap, give or take the slack.
        lte(calls.startedAt, to),
        gte(sql`coalesce(${calls.endedAt}, ${calls.startedAt})`, from),
        callHasNoSheet,
      ),
    )
    .orderBy(desc(calls.startedAt), desc(calls.id))
    .limit(1);
  return byTime?.id ?? null;
}

/**
 * The webhook-first case (src/server/justcall.ts, `applyCallEvent`, inside its
 * transaction with the call's row locked, once the call is on a lead): the
 * call gets the person's sheet with its call id on that lead, else the
 * unattached sheet on the lead whose ticks overlap the call's time (the
 * agent's own, or anyone's when the agent isn't a CRM user), newest first.
 * Nothing when the call already has a sheet or is a missed call.
 */
export async function attachScriptSheetInTx(tx: Tx, call: Call): Promise<string | null> {
  if (!call.leadId || call.missed) return null;
  const [has] = await tx.select({ id: callScriptSheets.id }).from(callScriptSheets).where(eq(callScriptSheets.callId, call.id)).limit(1);
  if (has) return null;
  const free = and(eq(callScriptSheets.leadId, call.leadId), isNull(callScriptSheets.callId));
  let [sheet] = call.callSid
    ? await tx
        .select({ id: callScriptSheets.id })
        .from(callScriptSheets)
        .where(and(free, eq(callScriptSheets.callSid, call.callSid)))
        .orderBy(desc(callScriptSheets.startedAt))
        .limit(1)
    : [];
  if (!sheet && call.startedAt) {
    const start = call.startedAt.getTime();
    const end = (call.endedAt ?? call.startedAt).getTime();
    [sheet] = await tx
      .select({ id: callScriptSheets.id })
      .from(callScriptSheets)
      .where(
        and(
          free,
          call.agentUserId ? eq(callScriptSheets.userId, call.agentUserId) : undefined,
          lte(callScriptSheets.startedAt, new Date(end + CALL_MATCH_SLACK_MS)),
          gte(callScriptSheets.updatedAt, new Date(start - CALL_MATCH_SLACK_MS)),
        ),
      )
      .orderBy(desc(callScriptSheets.startedAt))
      .limit(1);
  }
  if (!sheet) return null;
  // Only if still free: a tick's own attach (`attachSheet`, for another call) may have got there first.
  const done = await tx
    .update(callScriptSheets)
    .set({ callId: call.id, updatedAt: new Date() })
    .where(and(eq(callScriptSheets.id, sheet.id), isNull(callScriptSheets.callId)))
    .returning({ id: callScriptSheets.id });
  return done.length ? sheet.id : null;
}

// --- Showing saved sheets -----------------------------------------------------------

/** The sheets on these calls (one per call), for the lead's Calls panel. */
export async function loadCallSheets(db: Database, callIds: string[]): Promise<Map<string, ScriptSheetSummary>> {
  const out = new Map<string, ScriptSheetSummary>();
  if (!callIds.length) return out;
  const rows = await db
    .select({ id: callScriptSheets.id, callId: callScriptSheets.callId, snapshot: callScriptSheets.scriptSnapshot, ticked: callScriptSheets.ticked })
    .from(callScriptSheets)
    .where(inArray(callScriptSheets.callId, callIds))
    .orderBy(asc(callScriptSheets.updatedAt));
  for (const r of rows) {
    if (r.callId) out.set(r.callId, summarizeSheet({ id: r.id, snapshot: readSnapshot(r.snapshot), ticked: readTicked(r.ticked) }));
  }
  return out;
}

/**
 * Sheets on the lead not (yet) attached to a call, each under the "Call
 * started" timeline row it belongs to: the newest `justcall_call` row by the
 * same person at or before the sheet's start (plus the slack), at most two
 * hours before it. A sheet with no such row (an incoming call, a call dialled
 * outside the CRM) isn't on the timeline; it shows on the call once JustCall
 * reports it.
 */
export async function loadTimelineSheets(
  db: Database,
  leadId: string,
  callStarted: { id: string; changedById: string | null; at: Date }[],
): Promise<Map<string, ScriptSheetSummary[]>> {
  const out = new Map<string, ScriptSheetSummary[]>();
  if (!callStarted.length) return out;
  const rows = await db
    .select({
      id: callScriptSheets.id,
      userId: callScriptSheets.userId,
      startedAt: callScriptSheets.startedAt,
      snapshot: callScriptSheets.scriptSnapshot,
      ticked: callScriptSheets.ticked,
    })
    .from(callScriptSheets)
    .where(and(eq(callScriptSheets.leadId, leadId), isNull(callScriptSheets.callId)))
    .orderBy(asc(callScriptSheets.startedAt))
    .limit(200);
  for (const sheet of rows) {
    const latest = sheet.startedAt.getTime() + CALL_MATCH_SLACK_MS;
    const earliest = sheet.startedAt.getTime() - TIMELINE_SHEET_WINDOW_MS;
    let best: { id: string; at: number } | null = null;
    for (const row of callStarted) {
      const at = row.at.getTime();
      if (row.changedById !== sheet.userId || at > latest || at < earliest) continue;
      if (!best || at > best.at) best = { id: row.id, at };
    }
    if (!best) continue;
    const list = out.get(best.id) ?? [];
    list.push(summarizeSheet({ id: sheet.id, snapshot: readSnapshot(sheet.snapshot), ticked: readTicked(sheet.ticked) }));
    out.set(best.id, list);
  }
  return out;
}
