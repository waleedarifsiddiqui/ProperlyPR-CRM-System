import { getSessionState, type CurrentUser } from "./auth";
import { decideAccess } from "./sign-in-policy";

/**
 * For route handlers that the browser calls with fetch/EventSource: answers
 * 401 (signed out, pending, disabled) instead of redirecting to an HTML page.
 * The server functions the handler then calls still run `requireUser()`
 * themselves; this only picks a better response for scripts.
 */
export async function apiUser(): Promise<{ user: CurrentUser } | { response: Response }> {
  const state = await getSessionState();
  const decision = decideAccess(state);
  if (decision === "allow") return { user: state.user! };
  const message =
    decision === "pending"
      ? "Your account is waiting for an admin to approve it."
      : "Sign in with your properlypr.com account.";
  return {
    response: Response.json({ error: message }, { status: 401, headers: { "Cache-Control": "no-store" } }),
  };
}

export function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Unit 3.17: a POST from the CRM's own pages (the browser sends Origin on
 * cross-site POSTs; none means not a cross-site browser request). The same
 * check as the import route's.
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
