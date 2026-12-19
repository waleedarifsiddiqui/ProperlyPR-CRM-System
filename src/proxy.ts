import { NextResponse, type NextRequest } from "next/server";
import { hasSessionCookie, isPublicPath } from "@/lib/session-cookie";

/**
 * Optimistic sign-in check (node_modules/next/dist/docs/app/guides/authentication.md,
 * "Optimistic checks with Proxy"): a request for an app page without any
 * session cookie gets a plain 307 to /sign-in before anything renders.
 *
 * This only looks for the cookie. Whether the session is valid and the user
 * approved is decided by `requireUser()` (src/server/auth.ts), which the app
 * layout and every server function call. Never rely on this file for security.
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublicPath(pathname)) return NextResponse.next();

  const names = request.cookies.getAll().map((cookie) => cookie.name);
  if (hasSessionCookie(names)) return NextResponse.next();

  return NextResponse.redirect(new URL("/sign-in", request.url));
}

export const config = {
  // Everything except Next.js internals, API routes and files with an
  // extension (favicon.ico, images, ...).
  matcher: ["/((?!api/|_next/|auth/|.*\\.[a-zA-Z0-9]+$).*)"],
};
