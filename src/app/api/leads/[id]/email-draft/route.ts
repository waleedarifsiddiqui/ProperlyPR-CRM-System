import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { draftLeadEmail } from "@/server/ai-draft-any";
import { apiUser, jsonError } from "@/server/api-auth";
import {
  DoNotCallError,
  DoNotEmailError,
  ForbiddenError,
  InvalidInputError,
  isExpectedError,
  NotConfiguredError,
  NotFoundError,
  RateLimitedError,
} from "@/server/errors";

/**
 * POST /api/leads/:id/email-draft: "Draft with AI" in the compose panel (unit
 * 5.2; done rule docs/done/inbox-templates.md 5). Body (JSON, at most 4 KB):
 * `{ instruction?, replyTo?, stepTaskId? }`. Answers `{ subject, body, note }`
 * for the panel to fill in, or `{ error }`. Nothing is stored and nothing is
 * sent: the rep edits the draft and presses Send.
 *
 * A route handler rather than a Server Action: drafting can take half a
 * minute, and Next.js runs a tab's Server Actions one at a time
 * (node_modules/next/dist/docs/app/guides/server-actions.md, "Sequential
 * dispatch on the client"), so an action would hold up everything else the
 * rep does meanwhile. It doesn't change data
 * (node_modules/next/dist/docs/app/guides/backend-for-frontend.md).
 *
 * 401 when signed out, pending or disabled; `draftLeadEmail` runs
 * `requireUser()` again and every check `sendLeadEmail` makes (a lead the
 * person may not edit is 404; do not call, do not email and the rest are
 * 403), before anything goes to Anthropic. A request from another site is
 * refused (the browser sends Origin on cross-site POSTs), and only JSON is
 * read.
 */

const BODY_MAX_BYTES = 4096;

function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function statusFor(error: Error): number {
  if (error instanceof NotFoundError) return 404;
  if (error instanceof DoNotCallError || error instanceof DoNotEmailError || error instanceof ForbiddenError) return 403;
  if (error instanceof RateLimitedError) return 429;
  if (error instanceof NotConfiguredError) return 503;
  if (error instanceof InvalidInputError) return 400;
  return 400;
}

export async function POST(request: NextRequest, { params }: RouteContext<"/api/leads/[id]/email-draft">) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Drafts can only be asked for from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return jsonError("Send the request as JSON.", 415);
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > BODY_MAX_BYTES) return jsonError("That request is too long.", 413);
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > BODY_MAX_BYTES) return jsonError("That request is too long.", 413);
  let input: unknown;
  try {
    input = text ? JSON.parse(text) : {};
  } catch {
    return jsonError("Send the request as JSON.", 400);
  }
  const { id } = await params;
  try {
    const result = await draftLeadEmail(id, input);
    if (!result.ok) return jsonError(result.error, 502);
    return Response.json({ subject: result.subject, body: result.body, note: result.note }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (error instanceof RateLimitedError) headers["Retry-After"] = String(error.retryAfterSeconds);
      return Response.json({ error: error.message }, { status: statusFor(error), headers });
    }
    // Only the error's name: a database error's message carries the query's parameters.
    console.error("Drafting an email with AI failed", error instanceof Error ? error.name : "error");
    return jsonError("The CRM couldn't draft this email. Try again, or write it yourself.", 500);
  }
}
