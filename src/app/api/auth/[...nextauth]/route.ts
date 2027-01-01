import type { NextRequest } from "next/server";
import { handlers } from "@/server/auth";
import { isCalendarConnectCallback } from "@/server/calendar-connect";
import { handleCalendarConnectCallback } from "@/server/calendar-connect-route";
import { isGmailConnectCallback } from "@/server/gmail-connect";
import { handleGmailConnectCallback } from "@/server/gmail-connect-route";

// Auth.js routes: /api/auth/signin, /api/auth/callback/google (the redirect URI
// registered with Google), /api/auth/session, /api/auth/signout, ...
//
// Units 2.10 and 2.15: Google's return from connecting the shared mailbox
// (hunza.k@properlypr.com's gmail.send permission) comes to the same
// registered redirect URI. Its `state` starts
// with `gmail.`, which Auth.js never uses; those requests go to
// src/server/gmail-connect.ts and never reach Auth.js. Units 5.6 and 3.19a:
// an admin connecting the company meetings calendar comes back the same way
// with a `calendar.` state (src/server/calendar-connect.ts). Everything else is
// Auth.js's, unchanged.
export async function GET(request: NextRequest) {
  if (isGmailConnectCallback(request.nextUrl)) return handleGmailConnectCallback(request);
  if (isCalendarConnectCallback(request.nextUrl)) return handleCalendarConnectCallback(request);
  return handlers.GET(request);
}

export const { POST } = handlers;
