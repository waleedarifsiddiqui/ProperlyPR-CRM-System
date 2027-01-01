import type { NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import { getDb as getAppDb, type Database } from "@/db/client";
import { ALLOWED_EMAIL_DOMAIN } from "@/db/schema";
import {
  AUTH_STUB_PROVIDER_ID,
  isAuthStubEnabled,
  parseAdminEmails,
  stubClaimsFor,
  type GoogleClaims,
} from "./sign-in-policy";
import { audit } from "./audit";
import { publishUsersChanged } from "./events";
import { countPendingUsers, findOrCreateUserFromGoogle, findUserByAnyEmail } from "./users";

/**
 * Auth.js configuration, kept apart from `NextAuth()` itself (src/server/auth.ts)
 * so the providers and callbacks can be unit-tested against a test database.
 *
 * Sessions are JWTs in an encrypted cookie that carries only the user's id.
 * Role and status are read from the `users` table on every request (see
 * `getCurrentUser` in auth.ts), so approving, disabling or changing the role
 * of a user takes effect at once.
 */

type Env = Partial<Record<string, string | undefined>>;

export interface AuthConfigDeps {
  env?: Env;
  getDb?: () => Promise<Database>;
}

/** Sign-in page error codes (`/sign-in?error=...`). */
export const SIGN_IN_ERROR = {
  /** Not a properlypr.com Google Workspace account (done rule 1). */
  domain: "domain",
  /** The account exists but an admin has disabled it. */
  disabled: "disabled",
  /** The session belonged to a user that no longer exists. */
  removed: "removed",
} as const;

const REFUSED = `/sign-in?error=${SIGN_IN_ERROR.domain}`;
const DISABLED = `/sign-in?error=${SIGN_IN_ERROR.disabled}`;

/**
 * The sign-in providers: Google always; the e2e test stub only when
 * E2E_AUTH_STUB=1 and NODE_ENV is not "production".
 */
export function buildProviders(env: Env = process.env): NextAuthConfig["providers"] {
  const providers: NextAuthConfig["providers"] = [
    Google({
      // The project's env var names (docs/decisions.md), not Auth.js's
      // default AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET.
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      authorization: {
        params: {
          // Pre-filters Google's account picker to the ProperlyPR Workspace.
          // Only a convenience: the user can strip it from the URL, so the
          // signIn callback checks the returned `hd` claim itself.
          hd: ALLOWED_EMAIL_DOMAIN,
          prompt: "select_account",
        },
      },
    }),
  ];

  if (isAuthStubEnabled(env)) {
    providers.push(
      Credentials({
        id: AUTH_STUB_PROVIDER_ID,
        name: "Test sign-in (end-to-end tests only)",
        credentials: { email: { label: "Email", type: "email" } },
        authorize(credentials) {
          // Checked again at call time, in case the env changed.
          if (!isAuthStubEnabled(env)) return null;
          const email = typeof credentials?.email === "string" ? credentials.email.trim() : "";
          if (!email) return null;
          // The domain check happens in the signIn callback, exactly as for Google.
          return { id: email.toLowerCase(), email: email.toLowerCase(), name: email.split("@")[0] };
        },
      }),
    );
  }

  return providers;
}

export function buildAuthConfig({
  env = process.env,
  getDb = getAppDb,
}: AuthConfigDeps = {}): NextAuthConfig {
  return {
    providers: buildProviders(env),
    session: { strategy: "jwt" },
    pages: {
      signIn: "/sign-in",
      // Auth.js's own errors (e.g. ?error=Configuration) land on the sign-in page too.
      error: "/sign-in",
    },
    callbacks: {
      /**
       * Done rule 1, enforced on the server: refuse anything that is not a
       * verified properlypr.com Google Workspace account, before any user row
       * or session is created. Returning a URL refuses the sign-in and sends
       * the browser there.
       */
      async signIn({ account, profile, user }) {
        let claims: GoogleClaims;
        if (account?.provider === "google") {
          claims = (profile ?? {}) as GoogleClaims;
        } else if (account?.provider === AUTH_STUB_PROVIDER_ID && isAuthStubEnabled(env)) {
          claims = { ...stubClaimsFor(user?.email), name: user?.name ?? undefined };
        } else {
          return REFUSED;
        }

        const db = await getDb();
        const provider = account.provider === "google" ? "google" : "test";
        // Unit 6.3 (done rule platform.md 7, "sign-ins"): every attempt that reaches the check is a row,
        // written in the same transaction as the user row it creates or updates.
        const { result, refusal } = await db.transaction(async (tx) => {
          const result = await findOrCreateUserFromGoogle(tx, claims, {
            initialAdminEmails: parseAdminEmails(env.INITIAL_ADMIN_EMAILS),
          });
          if (!result.ok) {
            const attempted = typeof claims.email === "string" ? claims.email.trim().toLowerCase().slice(0, 320) : "";
            await audit(tx, {
              actor: { system: "sign_in", label: attempted || null },
              action: "sign_in_refused",
              target: { type: "session", label: attempted || "unknown account" },
              details: { reason: result.reason, provider },
              source: "sign_in",
            });
            return { result, refusal: REFUSED };
          }
          const label = result.user.name?.trim() ? `${result.user.name.trim()} (${result.user.email})` : result.user.email;
          if (result.user.status === "disabled") {
            await audit(tx, {
              actor: result.user,
              action: "sign_in_refused",
              target: { type: "user", id: result.user.id, label },
              details: { reason: "disabled", provider },
              source: "sign_in",
            });
            return { result, refusal: DISABLED };
          }
          await audit(tx, [
            ...(result.created
              ? [
                  {
                    actor: result.user,
                    action: "user.signed_up" as const,
                    target: { type: "user" as const, id: result.user.id, label },
                    after: { email: result.user.email, role: result.user.role, status: result.user.status },
                    source: "sign_in" as const,
                  },
                ]
              : []),
            {
              actor: result.user,
              action: "sign_in",
              target: { type: "user", id: result.user.id, label },
              details: { provider, status: result.user.status, role: result.user.role },
              source: "sign_in",
            },
          ]);
          return { result, refusal: null };
        });
        if (refusal || !result.ok) return refusal ?? REFUSED;
        if (result.created && result.user.status === "pending") {
          // A new sign-up: admins' "waiting for approval" badges go up live.
          publishUsersChanged({ pendingCount: await countPendingUsers(db), subjectId: result.user.id });
        }
        return true;
      },

      /**
       * On sign-in, swaps the provider's id for our `users.id`. Afterwards the
       * token is returned unchanged (no database work on every request).
       */
      async jwt({ token, account }) {
        if (!account) return token;
        const email = typeof token.email === "string" ? token.email : "";
        // Any of the person's sign-in emails (unit 3.31): the session is always their one user row.
        const user = email ? await findUserByAnyEmail(await getDb(), email) : null;
        // No row means the signIn callback refused; never issue a session.
        if (!user) return null;
        return { sub: user.id, uid: user.id, email: user.email, name: user.name, picture: user.image };
      },

      session({ session, token }) {
        const uid = typeof token.uid === "string" ? token.uid : undefined;
        return {
          ...session,
          user: {
            id: uid,
            email: typeof token.email === "string" ? token.email : "",
            name: typeof token.name === "string" ? token.name : null,
            image: typeof token.picture === "string" ? token.picture : null,
          },
        };
      },
    },
  };
}
