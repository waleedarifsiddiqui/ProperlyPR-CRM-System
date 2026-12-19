import type { CallReviewView } from "./import-types";
import { formatPhone } from "./phone";

/**
 * Wording for calls on Review (unit 2.2). Pure, safe in the browser; the
 * server builds the `CallReviewView` (src/server/call-review.ts).
 */

/** "(609) 520-0900", JustCall's number as sent when it isn't a US number, or "an unknown number". */
export function callNumberLabel(phone: string | null): string {
  if (!phone) return "an unknown number";
  return formatPhone(phone);
}

/** "from" for a call someone made to us, "to" for one we made, "with" when JustCall didn't say. */
export function callPreposition(direction: CallReviewView["direction"]): "from" | "to" | "with" {
  return direction === "incoming" ? "from" : direction === "outgoing" ? "to" : "with";
}

/** "Incoming", "Outgoing" or "Not known". */
export function callDirectionLabel(direction: CallReviewView["direction"]): string {
  return direction === "incoming" ? "Incoming" : direction === "outgoing" ? "Outgoing" : "Not known";
}

/**
 * The item's title: "Call from (609) 520-0900 matched no organization",
 * "Call to (609) 520-0900 matches 3 organizations".
 */
export function callReviewTitle(
  reason: "unmatched_call" | "multi_match_call",
  call: Pick<CallReviewView, "phone" | "direction" | "candidateCount">,
): string {
  const head = `Call ${callPreposition(call.direction)} ${callNumberLabel(call.phone)}`;
  if (reason === "unmatched_call") return `${head} matched no organization`;
  const n = call.candidateCount;
  return n === 1 ? `${head} matches 1 organization` : `${head} matches ${n} organizations`;
}

/** "45 s", "10 min 33 s", "1 h 2 min", or "Not known". */
export function formatCallDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "Not known";
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return s % 60 ? `${minutes} min ${s % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** A recording link the browser may open: http or https only (anything else is dropped). */
export function safeRecordingUrl(url: string | null | undefined): string | null {
  const text = url?.trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    // JustCall's own URL, unchanged (it may be signed); only the scheme is checked.
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? text : null;
  } catch {
    return null;
  }
}
