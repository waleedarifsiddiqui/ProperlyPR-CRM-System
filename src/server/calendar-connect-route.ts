import { NextResponse, type NextRequest } from "next/server";
import { CALENDAR_RESULT_COOKIE, CALENDAR_RESULT_MAX_AGE_S, type CalendarConnectResult } from "@/lib/meetings";
import { isPopupRequest, popupDonePath } from "@/lib/google-popup";
import { getSessionState } from "./auth";
import {
  CALENDAR_CONNECT_COOKIE,
  CALENDAR_CONNECT_MAX_AGE_S,
  finishCalendarConnect,
  startCalendarConnect,
} from "./calendar-connect";
import { GMAIL_CALLBACK_PATH } from "./gmail-connect";
import { crmPublicUrl } from "./public-url";

/**
 * The two HTTP ends of the company meetings calendar's connect trip (unit
 * 5.6, made the one company calendar in unit 3.19a; the logic, including the
 * admin-only check, is in src/server/calendar-connect.ts), like the shared
 * mailbox's (src/server/gmail-connect-route.ts):
 *  - `GET /api/calendar/connect?returnTo=/settings` sets the encrypted trip
 *    cookie and sends the browser to Google (a rep gets `not_allowed` back);
 *  - Google's return to `/api/auth/callback/google` with a `calendar.` state
 *    (src/app/api/auth/[...nextauth]/route.ts hands it here) finishes it and
 *    returns to the page, with the result in a two-minute cookie Settings reads.
 */

function seeOther(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

function withResult(response: NextResponse, result: CalendarConnectResult, secure: boolean): NextResponse {
  response.cookies.set(CALENDAR_RESULT_COOKIE, result, { path: "/", maxAge: CALENDAR_RESULT_MAX_AGE_S, sameSite: "lax", secure });
  return response;
}

async function approvedUser() {
  const { user } = await getSessionState();
  return user && user.status === "approved" ? user : null;
}

export async function handleCalendarConnectStart(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  if (!user) return seeOther("/sign-in");
  const baseUrl = await crmPublicUrl();
  const secure = (baseUrl ?? "").startsWith("https://");
  // Unit 3.36: the popup way returns to the page that hands the result to the CRM page and closes itself.
  const returnTo = isPopupRequest(request.nextUrl.searchParams) ? popupDonePath("calendar") : request.nextUrl.searchParams.get("returnTo");
  const started = startCalendarConnect(user, { returnTo, baseUrl });
  if (!started.ok) return withResult(seeOther(started.redirectTo), started.result, secure);
  const response = seeOther(started.url);
  response.cookies.set(CALENDAR_CONNECT_COOKIE, started.cookie, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: GMAIL_CALLBACK_PATH,
    maxAge: CALENDAR_CONNECT_MAX_AGE_S,
  });
  return response;
}

export async function handleCalendarConnectCallback(request: NextRequest): Promise<NextResponse> {
  const user = await approvedUser();
  const { redirectTo, result } = await finishCalendarConnect({
    user,
    sealed: request.cookies.get(CALENDAR_CONNECT_COOKIE)?.value,
    query: request.nextUrl.searchParams,
  });
  const response = seeOther(redirectTo);
  const secure = (await crmPublicUrl())?.startsWith("https://") === true;
  if (result !== "signed_out") withResult(response, result, secure);
  response.cookies.set(CALENDAR_CONNECT_COOKIE, "", { path: GMAIL_CALLBACK_PATH, maxAge: 0, httpOnly: true, sameSite: "lax" });
  return response;
}
