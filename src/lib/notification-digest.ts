import { parseTimeOfDay } from "./follow-up";

/**
 * Unit 3.2b (done rule notifications.md 9(b)): the admin digest's time of
 * day. Pure and safe in the browser (Settings' card and the server share it).
 */

/** "default 9:00 AM ET". */
export const DEFAULT_DIGEST_MINUTES = 9 * 60;

export type DigestTimeResult = { ok: true; minutes: number } | { ok: false; error: string };

/** Reads Settings' digest time: `{ time: "HH:MM" }`, US Eastern. */
export function parseDigestTime(input: unknown): DigestTimeResult {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const minutes = parseTimeOfDay(raw.time);
  if (minutes === null) return { ok: false, error: "Enter a time of day, like 09:00." };
  return { ok: true, minutes };
}
