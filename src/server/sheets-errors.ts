import type { SheetsErrorCode } from "@/lib/google-sheets";
import { isExpectedError, NotConfiguredError } from "./errors";
import { GoogleApiError } from "./google-api";
import { SheetsNotConnectedError, SheetsReconnectError } from "./sheets-connect";

/**
 * Unit 6.5: how the Google Sheets routes (Send to Google Sheet, the import
 * from a Sheet link) answer a failure, as JSON `{ error, code? }`. The
 * message is always safe to show (Google's errors never carry a token).
 * Null: not one of ours, the caller rethrows.
 */
export function sheetsErrorResponse(error: unknown): Response | null {
  const reply = (message: string, status: number, code?: SheetsErrorCode) =>
    Response.json(code ? { error: message, code } : { error: message }, { status, headers: { "Cache-Control": "no-store" } });
  if (error instanceof SheetsNotConnectedError) return reply(error.message, 409, "not_connected");
  if (error instanceof SheetsReconnectError) return reply(error.message, 409, "reconnect");
  if (error instanceof NotConfiguredError) return reply(error.message, 503, "not_configured");
  if (error instanceof GoogleApiError) {
    const status = error.kind === "rate_limited" ? 429 : 502;
    return reply(error.message, status);
  }
  if (isExpectedError(error)) return reply(error.message, error.name === "ForbiddenError" ? 403 : 400);
  return null;
}
