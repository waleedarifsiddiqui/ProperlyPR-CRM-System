import { NextResponse, type NextRequest } from "next/server";
import { SHEETS_RESULT_COOKIE, SHEETS_RESULT_MAX_AGE_S, type SheetsConnectionKind, type SheetsConnectResult } from "@/lib/google-sheets";
import { isPopupRequest, popupDonePath } from "@/lib/google-popup";
import { getSessionState } from "./auth";
import { GMAIL_CALLBACK_PATH } from "./gmail-connect";
import { crmPublicUrl } from "./public-url";
import { finishSheetsConnect, isSheetsConnectKind, SHEETS_CONNECT_COOKIE, SHEETS_CONNECT_MAX_AGE_S, startSheetsConnect } from "./sheets-connect";

/**
 * The two HTTP ends of the Google Sheets connect trip (unit 6.5; the logic
 * and the checks are in src/server/sheets-connect.ts), like the company
 * calendar's (src/server/calendar-connect-route.ts):
 *  - `GET /api/sheets/connect?kind=person|live&returnTo=/settings` sets the
 *    encrypted trip cookie and sends the browser to Google;
 *  - Google's return to `/api/auth/callback/google` with a `sheets.` state
 *    (src/app/api/auth/[...nextauth]/route.ts hands it here) finishes it and
 *    returns to the page, with `<kind>.<result>` in a two-minute cookie.
 */

function seeOther(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

function withResult(response: NextResponse, kind: SheetsConnectionKind, result: SheetsConnectResult, secure: boolean): NextResponse {
  response.cookies.set(SHEETS_RESULT_COOKIE, `${kind}.${result}`, { path: "/", maxAge: SHEETS_RESULT_MAX_AGE_S, sameSite: "lax", secure });
  return response;
}

async function approvedUser() {
  const { user } = await getSessionState();
  return user && user.status === "approved" ? user : null;
}

export async function handleSheetsConnectStart(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  if (!user) return seeOther("/sign-in");
  const baseUrl = await crmPublicUrl();
  const secure = (baseUrl ?? "").startsWith("https://");
  const kindParam = request.nextUrl.searchParams.get("kind");
  const kind: SheetsConnectionKind = isSheetsConnectKind(kindParam) ? kindParam : "person";
  // Unit 3.36: the popup way returns to the page that hands the result to the CRM page and closes itself.
  const returnTo = isPopupRequest(request.nextUrl.searchParams) ? popupDonePath("sheets", kind) : request.nextUrl.searchParams.get("returnTo");
  const started = startSheetsConnect(user, { kind, returnTo, baseUrl });
  if (!started.ok) return withResult(seeOther(started.redirectTo), kind, started.result, secure);
  const response = seeOther(started.url);
  response.cookies.set(SHEETS_CONNECT_COOKIE, started.cookie, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: GMAIL_CALLBACK_PATH,
    maxAge: SHEETS_CONNECT_MAX_AGE_S,
  });
  return response;
}

export async function handleSheetsConnectCallback(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  const { redirectTo, kind, result } = await finishSheetsConnect({
    user,
    sealed: request.cookies.get(SHEETS_CONNECT_COOKIE)?.value,
    query: request.nextUrl.searchParams,
  });
  const response = seeOther(redirectTo);
  const secure = (await crmPublicUrl())?.startsWith("https://") === true;
  if (result !== "signed_out") withResult(response, kind, result, secure);
  response.cookies.set(SHEETS_CONNECT_COOKIE, "", { path: GMAIL_CALLBACK_PATH, maxAge: 0, httpOnly: true, sameSite: "lax" });
  return response;
}
