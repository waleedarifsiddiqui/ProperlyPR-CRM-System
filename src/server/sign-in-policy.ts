import { ALLOWED_EMAIL_DOMAIN } from "@/db/schema";

/**
 * Who may sign in, and where a signed-in user may go. Pure functions only (no
 * database, no Next.js), so every rule here is unit-tested directly.
 *
 * Done rule 1 (docs/done/all-features.md): only properlypr.com Google
 * Workspace accounts can sign in; anything else is refused at sign-in.
 */

/** Message shown on /sign-in when an account is refused (done rule 1). */
export const DOMAIN_REFUSED_MESSAGE =
  "Only properlypr.com Google Workspace accounts can sign in.";

/** The claims from Google's ID token that the domain check reads. */
export interface GoogleClaims {
  email?: unknown;
  email_verified?: unknown;
  /** Google Workspace "hosted domain". Absent for consumer (gmail.com) accounts. */
  hd?: unknown;
  name?: unknown;
  picture?: unknown;
}

export type SignInRefusal = "not-workspace-account";

export type SignInDecision =
  | { ok: true; email: string }
  | { ok: false; reason: SignInRefusal; detail: string };

const ALLOWED_EMAIL = new RegExp(
  `^[^@\\s]+@${ALLOWED_EMAIL_DOMAIN.replace(/\./g, "\\.")}$`,
);

/** Lower-cases and trims an email; returns null for anything that is not a string. */
export function normaliseEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Whether an address is exactly `<local part>@properlypr.com` (case-insensitive). */
export function isAllowedEmail(email: unknown): boolean {
  const normalised = normaliseEmail(email);
  return normalised !== null && ALLOWED_EMAIL.test(normalised);
}

/**
 * The sign-in decision. Accepts only when all three hold:
 * - Google says the email is verified (`email_verified` is true),
 * - the email, lower-cased, is an @properlypr.com address,
 * - the `hd` (hosted domain) claim is properlypr.com, i.e. the account belongs
 *   to the ProperlyPR Google Workspace rather than being a consumer account
 *   that merely uses a properlypr.com address.
 *
 * The `hd` authorization parameter sent to Google only pre-filters the account
 * picker and can be removed by the user, so this check is the one that counts.
 */
export function decideSignIn(claims: GoogleClaims | null | undefined): SignInDecision {
  const refuse = (detail: string): SignInDecision => ({
    ok: false,
    reason: "not-workspace-account",
    detail,
  });

  if (!claims) return refuse("no profile");

  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!verified) return refuse("email not verified");

  const email = normaliseEmail(claims.email);
  if (email === null || !ALLOWED_EMAIL.test(email)) {
    return refuse("email is not an @properlypr.com address");
  }

  const hd = typeof claims.hd === "string" ? claims.hd.trim().toLowerCase() : null;
  if (hd !== ALLOWED_EMAIL_DOMAIN) {
    return refuse("account is not in the properlypr.com Google Workspace");
  }

  return { ok: true, email };
}

/**
 * Parses INITIAL_ADMIN_EMAILS (comma or whitespace separated). Addresses are
 * lower-cased; anything that is not an @properlypr.com address is dropped,
 * because such an account could never sign in anyway.
 */
export function parseAdminEmails(value: string | undefined): ReadonlySet<string> {
  const emails = new Set<string>();
  for (const part of (value ?? "").split(/[\s,;]+/)) {
    const email = normaliseEmail(part);
    if (email && ALLOWED_EMAIL.test(email)) emails.add(email);
  }
  return emails;
}

// --- Test-only sign-in stub --------------------------------------------------

/** Provider id of the end-to-end test stub. */
export const AUTH_STUB_PROVIDER_ID = "e2e-stub";

type Env = Partial<Record<string, string | undefined>>;

/**
 * Whether this code was compiled for `next dev` or the test runner. Written as
 * a direct `process.env.NODE_ENV` read on purpose: Next.js replaces that
 * expression with a literal when it compiles, so in a `next build` this is the
 * constant `false` and no runtime environment variable (not even a
 * non-standard NODE_ENV passed to `next start`) can turn the stub back on.
 * Evaluated once, when the module loads.
 */
const BUILT_FOR_DEV_OR_TEST =
  process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

/**
 * Whether the test-only sign-in stub is on. Needs all of:
 * - code built for development or tests (never a production build, see above),
 * - NODE_ENV at runtime not "production",
 * - E2E_AUTH_STUB=1.
 */
export function isAuthStubEnabled(env: Env = process.env): boolean {
  return BUILT_FOR_DEV_OR_TEST && env.NODE_ENV !== "production" && env.E2E_AUTH_STUB === "1";
}

/** Consumer Google domains: accounts on these never carry an `hd` claim. */
const CONSUMER_GOOGLE_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * The claims Google would send for an address, used by the e2e stub so that
 * stub sign-ins go through exactly the same `decideSignIn` check as real ones:
 * consumer addresses (gmail.com) get no `hd`; any other address gets its own
 * domain as `hd`, as a Workspace account on that domain would.
 */
export function stubClaimsFor(email: unknown): GoogleClaims {
  const normalised = normaliseEmail(email);
  const domain = normalised?.split("@")[1];
  return {
    email: normalised ?? undefined,
    email_verified: normalised !== null,
    hd: domain && !CONSUMER_GOOGLE_DOMAINS.has(domain) ? domain : undefined,
  };
}

// --- Where a signed-in user may go -------------------------------------------

export type UserRole = "admin" | "rep";
export type UserStatus = "pending" | "approved" | "disabled";

/**
 * What happens to a request, given the session's user row:
 * - `sign-in`:     no session → /sign-in
 * - `end-session`: the session's user is disabled or no longer exists → sign
 *                  out and show a message on /sign-in
 * - `pending`:     waiting for an admin → /pending
 * - `forbidden`:   approved, but the action needs an admin
 * - `allow`
 */
export type AccessDecision = "sign-in" | "end-session" | "pending" | "forbidden" | "allow";

/**
 * What GET /auth/end-session does for a session: sign out with a reason when
 * the account is disabled or gone, otherwise just send the browser where it
 * belongs (so the URL can't sign out an approved or pending user).
 */
export function endSessionTarget(session: {
  hasSession: boolean;
  user: { role: UserRole; status: UserStatus } | null;
}): { signOutTo: string } | { redirectTo: string } {
  switch (decideAccess(session)) {
    case "end-session":
      return { signOutTo: `/sign-in?error=${session.user ? "disabled" : "removed"}` };
    case "sign-in":
      return { redirectTo: "/sign-in" };
    case "pending":
      return { redirectTo: "/pending" };
    default:
      return { redirectTo: "/today" };
  }
}

export function decideAccess(
  session: { hasSession: boolean; user: { role: UserRole; status: UserStatus } | null },
  required: UserRole = "rep",
): AccessDecision {
  if (!session.hasSession) return "sign-in";
  const { user } = session;
  if (!user || user.status === "disabled") return "end-session";
  if (user.status === "pending") return "pending";
  if (required === "admin" && user.role !== "admin") return "forbidden";
  return "allow";
}
