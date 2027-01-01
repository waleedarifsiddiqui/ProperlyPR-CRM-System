/**
 * Which Claude model each AI feature uses (unit 3.37; done rules
 * `docs/done/ai-models.md` 1-3: "Call scoring uses Haiku 5.5; AI email drafts
 * stay on Opus 5.5; the model for each is set in one place (with an
 * environment variable override) so it can be changed without a code
 * change").
 *
 * The one place in the code that names a model id. Every request to
 * Anthropic takes its `model` from here:
 * - `AI_MODEL_CALL_SCORING`: call scoring (unit 4.6, src/server/call-scoring.ts).
 * - `AI_MODEL_DRAFTS`: the AI email drafts (3.7b's first email, 3.7b-2's
 *   follow-up emails and 3.13's four meeting emails, src/server/ai-draft.ts and
 *   src/server/ai-draft-follow-up.ts; and 5.2's "Draft with AI",
 *   src/server/ai-draft-any.ts).
 *
 * Each is overridden by the environment variable of the same name (a model
 * id such as `claude-sonnet-5-5`; empty or unset: the default). The variables
 * are read on the server only, once when this module loads, so a change takes
 * effect when the app restarts (Railway redeploys on a variable change). They
 * aren't `NEXT_PUBLIC_`, so they never reach the browser; in a browser bundle
 * (this file is pure, so src/lib/ai-draft.ts can re-export the drafts' model)
 * the defaults stand, and no browser code sends a request. The value is not
 * checked against Anthropic's list: a misspelt id makes every request of that
 * feature fail as refused (the feature's usual failure note), and Settings →
 * Scheduled jobs names it as set (`aiModelName`: `claude-haku-5-5` shows as
 * "Claude Haku 5.5", an id in another form as it is).
 */

type Env = Partial<Record<string, string | undefined>>;

/** The defaults, by the name of the variable that overrides each. */
export const AI_MODEL_DEFAULTS = {
  AI_MODEL_CALL_SCORING: "claude-haiku-5-5",
  AI_MODEL_DRAFTS: "claude-opus-5-5",
} as const;

export type AiModelSetting = keyof typeof AI_MODEL_DEFAULTS;

/** The server's environment; nothing in a browser. */
function serverEnv(): Env {
  return typeof window === "undefined" && typeof process !== "undefined" ? process.env : {};
}

/** The model for one feature: its variable when set (trimmed, not empty), else the default. */
export function aiModelFromEnv(setting: AiModelSetting, env: Env = serverEnv()): string {
  const override = env[setting]?.trim();
  return override ? override : AI_MODEL_DEFAULTS[setting];
}

/** Call scoring's model (unit 4.6): Claude Haiku 5.5 unless `AI_MODEL_CALL_SCORING` says otherwise. */
export const AI_MODEL_CALL_SCORING = aiModelFromEnv("AI_MODEL_CALL_SCORING");

/** The AI email drafts' model (3.7b, 3.7b-2, 3.13, 5.2): Claude Opus 5.5 unless `AI_MODEL_DRAFTS` says otherwise. */
export const AI_MODEL_DRAFTS = aiModelFromEnv("AI_MODEL_DRAFTS");

const FAMILY_ID = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/;

/**
 * A model id as the CRM names it to people: "claude-haiku-5-5" → "Claude Haiku 5.5",
 * "claude-opus-5" → "Claude Opus 5"; any other id (an override in another form) as it is.
 */
export function aiModelName(model: string): string {
  const match = FAMILY_ID.exec(model);
  if (!match) return model;
  const [, family, major, minor] = match;
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${minor ? `${major}.${minor}` : major}`;
}
