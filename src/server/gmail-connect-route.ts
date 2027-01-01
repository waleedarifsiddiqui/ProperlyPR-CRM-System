import { NextResponse, type NextRequest } from "next/server";
import { GMAIL_RESULT_COOKIE, GMAIL_RESULT_MAX_AGE_S, type GmailConnectResult } from "@/lib/email";
import { isPopupRequest, popupDonePath } from "@/lib/google-popup";
import { getSessionState } from "./auth";
import {
  finishGmailConnect,
  GMAIL_CALLBACK_PATH,
  GMAIL_CONNECT_COOKIE,
  GMAIL_CONNECT_MAX_AGE_S,
  startGmailConnect,
} from "./gmail-connect";
import { crmPublicUrl } from "./public-url";

/**
 * The two HTTP ends of the shared mailbox's connect trip (units 2.10 and
 * 2.15; the logic, including "only hunza.k@properlypr.com", is in
 * src/server/gmail-connect.ts):
 *  - `GET /api/gmail/connect?returnTo=/organizations/…` (src/app/api/gmail/connect)
 *    sets the encrypted trip cookie and sends the browser to Google;
 *  - Google's return to `/api/auth/callback/google` with a `gmail.` state
 *    (src/app/api/auth/[...nextauth]/route.ts hands it here) finishes it and
 *    sends the browser back to the page it came from, with the result in a
 *    two-minute cookie the compose panel reads (`GMAIL_RESULT_COOKIE`).
 * Redirects back into the CRM use relative addresses, so they never depend on
 * the Host header.
 */

function seeOther(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

/** The result for the page, readable by it; no secret in it. */
function withResult(response: NextResponse, result: GmailConnectResult, secure: boolean): NextResponse {
  response.cookies.set(GMAIL_RESULT_COOKIE, result, { path: "/", maxAge: GMAIL_RESULT_MAX_AGE_S, sameSite: "lax", secure });
  return response;
}

async function approvedUser() {
  const { user } = await getSessionState();
  return user && user.status === "approved" ? user : null;
}

export async function handleGmailConnectStart(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  if (!user) return seeOther("/sign-in");
  const baseUrl = await crmPublicUrl();
  // Unit 3.36: the popup way returns to the page that hands the result to the CRM page and closes itself.
  const returnTo = isPopupRequest(request.nextUrl.searchParams) ? popupDonePath("gmail") : request.nextUrl.searchParams.get("returnTo");
  const started = startGmailConnect(user, { returnTo, baseUrl });
  if (!started.ok) return withResult(seeOther(started.redirectTo), started.result, (baseUrl ?? "").startsWith("https://"));
  const response = seeOther(started.url);
  response.cookies.set(GMAIL_CONNECT_COOKIE, started.cookie, {
    httpOnly: true,
    // Google's return is a top-level GET from another site: Lax still sends it.
    sameSite: "lax",
    secure: (baseUrl ?? "").startsWith("https://"),
    path: GMAIL_CALLBACK_PATH,
    maxAge: GMAIL_CONNECT_MAX_AGE_S,
  });
  return response;
}

export async function handleGmailConnectCallback(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  const { redirectTo, result } = await finishGmailConnect({
    user,
    sealed: request.cookies.get(GMAIL_CONNECT_COOKIE)?.value,
    query: request.nextUrl.searchParams,
  });
  const response = seeOther(redirectTo);
  const secure = (await crmPublicUrl())?.startsWith("https://") === true;
  if (result !== "signed_out") withResult(response, result, secure);
  // One trip per cookie, whatever happened.
  response.cookies.set(GMAIL_CONNECT_COOKIE, "", { path: GMAIL_CALLBACK_PATH, maxAge: 0, httpOnly: true, sameSite: "lax" });
  return response;
}
