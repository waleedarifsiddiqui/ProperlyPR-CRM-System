import { nurtureDay, TRACK_KINDS, TRACK_LABELS, trackLength, trackStep, type TrackKind, type TrackVariant } from "./follow-up";

/**
 * Call scripts and talk tracks (unit 3.11; done rules `docs/done/call-scripts.md`).
 * Pure and safe in the browser; the server side is src/server/call-scripts.ts.
 *
 * Admins write scripts on Settings: a name, an opener, qualifying questions
 * (a checklist) and objection answers. Each script applies to one follow-up
 * track step that involves a call, or is the one default for first calls.
 * During a call the rep sees the matching script and ticks the questions
 * asked; the ticks are saved on a tick sheet (`call_script_sheets`) that is
 * attached to the call's log once JustCall reports the call.
 *
 * Which script shows (rule 1; the orchestrator's ruling, open question 831):
 * the lead's active track's current step, when that step involves a call and
 * a script is written for it (`scriptStepKey`); otherwise the default
 * first-call script; with no default, nothing (admins see "No script for
 * this step"). Scripts attach only to steps with a call (832). Incoming calls
 * show the default (833).
 */

/** One qualifying question. `id` stays the same when an admin edits the text, so a sheet's ticks keep pointing at it. */
export interface ScriptQuestion {
  id: string;
  text: string;
}

export interface ScriptObjection {
  objection: string;
  answer: string;
}

/** What a script applies to: the default for first calls, or one call step of a track. */
export type ScriptAppliesTo = { kind: "first_call" } | { kind: "step"; trackKind: TrackKind; stepKey: string };

/** A script as Settings lists and edits it (admins). */
export interface CallScriptView {
  id: string;
  name: string;
  appliesTo: ScriptAppliesTo;
  /** "First calls (default)", "Callback requested: Call at the agreed time", "Nurture: 30 days". */
  appliesToLabel: string;
  opener: string;
  questions: ScriptQuestion[];
  objections: ScriptObjection[];
  position: number;
}

/** What the tick sheet keeps of the script as it was shown (admins may edit the script later). */
export interface ScriptSnapshot {
  scriptName: string;
  /** The step the script was chosen for ("Callback requested: Day 3 call again", "First call"). */
  stepLabel: string;
  questions: ScriptQuestion[];
}

/**
 * The answer of GET /api/dock/script: the script to show for a call to this
 * lead, and the person's sheet for this call if they already ticked something.
 */
export interface ScriptForCall {
  leadId: string;
  /** What the script was chosen by: a step's own script, the default, or nothing. */
  matched: "step" | "default" | "none";
  /** The track step the lead is on, when the script was chosen for it (sent back with the first tick). */
  step: { trackKind: TrackKind; stepKey: string } | null;
  /** "Callback requested: Call at the agreed time", or "First call" for the default. */
  stepLabel: string | null;
  script: {
    id: string;
    name: string;
    opener: string;
    questions: ScriptQuestion[];
    objections: ScriptObjection[];
  } | null;
  /** The person's sheet for this call: its questions are the ones shown when they first ticked. */
  sheet: { id: string; ticked: string[]; snapshot: ScriptSnapshot; attached: boolean } | null;
  /** Admins only, when no script shows: "No script for this step". Null for reps. */
  adminNote: string | null;
  /** Whether the person may tick (they may edit the lead). */
  canTick: boolean;
}

/** A saved sheet as the call's log and the timeline show it. */
export interface ScriptSheetSummary {
  sheetId: string;
  scriptName: string;
  stepLabel: string;
  asked: number;
  total: number;
  questions: { text: string; asked: boolean }[];
}

export const FIRST_CALL_LABEL = "First calls (default)";
export const FIRST_CALL_STEP_LABEL = "First call";

export const SCRIPT_NAME_MAX = 80;
export const SCRIPT_OPENER_MAX = 4000;
export const SCRIPT_QUESTION_MAX = 300;
export const SCRIPT_QUESTIONS_MAX = 25;
export const SCRIPT_OBJECTION_MAX = 300;
export const SCRIPT_ANSWER_MAX = 2000;
export const SCRIPT_OBJECTIONS_MAX = 20;
const QUESTION_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Nurture's endless check-ins share three scripts: after 30 days, after 60 days, then every 90 days. */
export const NURTURE_SCRIPT_KEYS = ["30", "60", "90"] as const;

function nurtureKey(variant: TrackVariant, index: number): string {
  const day = nurtureDay(variant, index);
  return day === 31 ? "30" : day === 61 ? "60" : "90";
}

/**
 * The script key of a track's step, or null when the step involves no call
 * (an email step). Steps are 0-based, as `lead_tracks.step_index`. Nurture's
 * endless index is bucketed like its templates (`stepTemplateKey`): the
 * 30-day and 60-day check-ins, then every 90-day one (the first check-in
 * after Not interested is 90 days too).
 */
export function scriptStepKey(kind: TrackKind, variant: TrackVariant, index: number): string | null {
  const step = trackStep(kind, variant, index);
  if (!step || step.action === "email") return null;
  return kind === "nurture" ? nurtureKey(variant, index) : String(index);
}

/** The steps a script may apply to: every step with a call, in track order, with the track's and the step's names. */
export interface ScriptStepChoice {
  trackKind: TrackKind;
  stepKey: string;
  label: string;
}

function choicesFor(kind: TrackKind): ScriptStepChoice[] {
  if (kind === "nurture") return NURTURE_SCRIPT_KEYS.map((key) => ({ trackKind: kind, stepKey: key, label: stepLabelOf(kind, key) }));
  const out: ScriptStepChoice[] = [];
  const length = trackLength(kind) ?? 0;
  for (let index = 0; index < length; index++) {
    const key = scriptStepKey(kind, null, index);
    if (key !== null) out.push({ trackKind: kind, stepKey: key, label: stepLabelOf(kind, key) });
  }
  return out;
}

export const SCRIPT_STEP_CHOICES: readonly ScriptStepChoice[] = TRACK_KINDS.flatMap(choicesFor);

function stepLabelOf(kind: TrackKind, stepKey: string): string {
  if (kind === "nurture") {
    return `${TRACK_LABELS.nurture}: ${stepKey === "90" ? "every 90 days" : `${stepKey} days`}`;
  }
  const step = trackStep(kind, null, Number(stepKey));
  return `${TRACK_LABELS[kind]}: ${step?.name ?? `step ${Number(stepKey) + 1}`}`;
}

/** Whether (kind, stepKey) is a step a script may apply to. */
export function isScriptStep(kind: unknown, stepKey: unknown): kind is TrackKind {
  return SCRIPT_STEP_CHOICES.some((c) => c.trackKind === kind && c.stepKey === stepKey);
}

/** "First calls (default)", or the step's label. */
export function appliesToLabel(appliesTo: ScriptAppliesTo): string {
  return appliesTo.kind === "first_call" ? FIRST_CALL_LABEL : stepLabelOf(appliesTo.trackKind, appliesTo.stepKey);
}

/** The step label kept on a sheet: the step's label, or "First call" for the default. */
export function sheetStepLabel(step: { trackKind: TrackKind; stepKey: string } | null): string {
  return step && isScriptStep(step.trackKind, step.stepKey) ? stepLabelOf(step.trackKind, step.stepKey) : FIRST_CALL_STEP_LABEL;
}

/** "Questions asked: 3 of 5". */
export function askedLine(summary: Pick<ScriptSheetSummary, "asked" | "total">): string {
  return `Questions asked: ${summary.asked} of ${summary.total}`;
}

/** A sheet's summary from what it stored (ticks not among the snapshot's questions don't count). */
export function summarizeSheet(sheet: { id: string; snapshot: ScriptSnapshot; ticked: string[] }): ScriptSheetSummary {
  const ticked = new Set(sheet.ticked);
  const questions = sheet.snapshot.questions.map((q) => ({ text: q.text, asked: ticked.has(q.id) }));
  return {
    sheetId: sheet.id,
    scriptName: sheet.snapshot.scriptName,
    stepLabel: sheet.snapshot.stepLabel,
    asked: questions.filter((q) => q.asked).length,
    total: questions.length,
    questions,
  };
}

/** Reads a stored snapshot defensively (jsonb written by this code, but never trusted blindly). */
export function readSnapshot(value: unknown): ScriptSnapshot {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const questions = Array.isArray(v.questions)
    ? v.questions
        .filter((q): q is { id: string; text: string } => !!q && typeof q === "object" && typeof (q as ScriptQuestion).id === "string" && typeof (q as ScriptQuestion).text === "string")
        .map((q) => ({ id: q.id, text: q.text }))
    : [];
  return {
    scriptName: typeof v.scriptName === "string" ? v.scriptName : "Script",
    stepLabel: typeof v.stepLabel === "string" ? v.stepLabel : FIRST_CALL_STEP_LABEL,
    questions,
  };
}

/** Reads stored ticks: question ids only. */
export function readTicked(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
}

// --- The editor's input ----------------------------------------------------------

/** What the Settings editor sends: a question without an id is new (the server gives it one). */
export interface CallScriptInput {
  name: string;
  appliesTo: ScriptAppliesTo;
  opener: string;
  questions: { id?: string | null; text: string }[];
  objections: ScriptObjection[];
}

export type ScriptField = "name" | "appliesTo" | "opener" | "questions" | "objections";

export type ParsedScript =
  | {
      ok: true;
      value: { name: string; appliesTo: ScriptAppliesTo; opener: string; questions: { id: string | null; text: string }[]; objections: ScriptObjection[] };
    }
  | { ok: false; error: string; field: ScriptField };

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";
}

/**
 * Checks a script from the editor (in the browser before saving, and on the
 * server again). Blank questions and blank objection pairs are dropped; the
 * problems are said in plain words and name the field.
 */
export function parseCallScriptInput(raw: unknown): ParsedScript {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const name = text(input.name).replace(/\s+/g, " ");
  if (!name) return { ok: false, field: "name", error: "Give the script a name, for example “First call” or “Callback”." };
  if (name.length > SCRIPT_NAME_MAX) return { ok: false, field: "name", error: `Keep the name to ${SCRIPT_NAME_MAX} characters or fewer.` };

  const appliesRaw = (input.appliesTo && typeof input.appliesTo === "object" ? input.appliesTo : {}) as Record<string, unknown>;
  let appliesTo: ScriptAppliesTo;
  if (appliesRaw.kind === "first_call") appliesTo = { kind: "first_call" };
  else if (appliesRaw.kind === "step" && isScriptStep(appliesRaw.trackKind, appliesRaw.stepKey)) {
    appliesTo = { kind: "step", trackKind: appliesRaw.trackKind, stepKey: String(appliesRaw.stepKey) };
  } else {
    return { ok: false, field: "appliesTo", error: "Choose what the script is for: first calls, or a follow-up step with a call." };
  }

  const opener = text(input.opener);
  if (opener.length > SCRIPT_OPENER_MAX) {
    return { ok: false, field: "opener", error: `Keep the opener to ${SCRIPT_OPENER_MAX} characters or fewer.` };
  }

  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  const questions: { id: string | null; text: string }[] = [];
  const seen = new Set<string>();
  for (const q of rawQuestions) {
    const item = (q && typeof q === "object" ? q : {}) as Record<string, unknown>;
    const words = text(item.text).replace(/\s+/g, " ");
    if (!words) continue;
    if (words.length > SCRIPT_QUESTION_MAX) {
      return { ok: false, field: "questions", error: `Question ${questions.length + 1} is too long. Keep each question to ${SCRIPT_QUESTION_MAX} characters or fewer.` };
    }
    const id = typeof item.id === "string" && QUESTION_ID.test(item.id) && !seen.has(item.id) ? item.id : null;
    if (id) seen.add(id);
    questions.push({ id, text: words });
  }
  if (questions.length > SCRIPT_QUESTIONS_MAX) {
    return { ok: false, field: "questions", error: `A script can have at most ${SCRIPT_QUESTIONS_MAX} questions.` };
  }

  const rawObjections = Array.isArray(input.objections) ? input.objections : [];
  const objections: ScriptObjection[] = [];
  for (const o of rawObjections) {
    const item = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
    const objection = text(item.objection).replace(/\s+/g, " ");
    const answer = text(item.answer);
    if (!objection && !answer) continue;
    const n = objections.length + 1;
    if (!objection) return { ok: false, field: "objections", error: `Objection ${n} has an answer but no objection. Write what they say, or clear the answer.` };
    if (!answer) return { ok: false, field: "objections", error: `Objection ${n} (“${objection}”) has no answer. Write what to say back, or remove it.` };
    if (objection.length > SCRIPT_OBJECTION_MAX) return { ok: false, field: "objections", error: `Objection ${n} is too long. Keep it to ${SCRIPT_OBJECTION_MAX} characters or fewer.` };
    if (answer.length > SCRIPT_ANSWER_MAX) return { ok: false, field: "objections", error: `The answer to objection ${n} is too long. Keep it to ${SCRIPT_ANSWER_MAX} characters or fewer.` };
    objections.push({ objection, answer });
  }
  if (objections.length > SCRIPT_OBJECTIONS_MAX) {
    return { ok: false, field: "objections", error: `A script can have at most ${SCRIPT_OBJECTIONS_MAX} objections.` };
  }

  if (!opener && questions.length === 0) {
    return { ok: false, field: "questions", error: "Write an opener or at least one question: a script with neither has nothing to show on a call." };
  }
  return { ok: true, value: { name, appliesTo, opener, questions, objections } };
}
