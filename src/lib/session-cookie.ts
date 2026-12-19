/**
 * Auth.js session cookie names: `authjs.session-token` over http,
 * `__Secure-authjs.session-token` over https, with a `.0`, `.1`, ... suffix
 * when a large token is split into chunks.
 */
const SESSION_COOKIE = /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/;

/**
 * Whether a request carries an Auth.js session cookie. Used by the proxy for
 * an optimistic "are they signed in at all?" check; it does not verify the
 * cookie. The real check (`requireUser` in src/server/auth.ts) decrypts the
 * session and reads the user's row.
 */
export function hasSessionCookie(cookieNames: Iterable<string>): boolean {
  for (const name of cookieNames) {
    if (SESSION_COOKIE.test(name)) return true;
  }
  return false;
}

/** Paths that never need a session: sign-in, the pending page, auth routes, APIs. */
export function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/sign-in" ||
    pathname === "/pending" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/_next/")
  );
}
