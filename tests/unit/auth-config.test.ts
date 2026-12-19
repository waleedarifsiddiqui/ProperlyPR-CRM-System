import { eq, sql } from "drizzle-orm";
import type { NextAuthConfig } from "next-auth";
import { describe, expect, it, vi } from "vitest";
import { users } from "@/db/schema";
import { buildAuthConfig, buildProviders } from "@/server/auth-config";
import { setupTestDb } from "../helpers/db";

const db = setupTestDb();

type Provider = { id: string; type: string; options?: Record<string, unknown> };

/** Providers as Auth.js resolves them: an id in `options` overrides the default. */
function providers(env: Record<string, string | undefined>): Provider[] {
  return buildProviders(env).map((p) => {
    const provider = (typeof p === "function" ? p() : p) as Provider;
    const id = typeof provider.options?.id === "string" ? provider.options.id : provider.id;
    return { ...provider, id };
  });
}

const ENV = {
  NODE_ENV: "development",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  INITIAL_ADMIN_EMAILS: "waleed@properlypr.com,hunza@properlypr.com,social@properlypr.com",
};

describe("providers", () => {
  it("has no test stub when NODE_ENV is production, even with E2E_AUTH_STUB=1", () => {
    const list = providers({ ...ENV, NODE_ENV: "production", E2E_AUTH_STUB: "1" });
    expect(list.map((p) => p.id)).toEqual(["google"]);
    expect(list.some((p) => p.type === "credentials")).toBe(false);
  });

  it("has no test stub without E2E_AUTH_STUB=1", () => {
    expect(providers(ENV).map((p) => p.id)).toEqual(["google"]);
  });

  it("adds the test stub only with E2E_AUTH_STUB=1 outside production", () => {
    expect(providers({ ...ENV, E2E_AUTH_STUB: "1" }).map((p) => p.id)).toEqual([
      "google",
      "e2e-stub",
    ]);
  });

  it("has no test stub in code built for production, whatever NODE_ENV says at runtime", async () => {
    // A production build compiles with NODE_ENV=production; model that by
    // loading fresh copies of the modules while NODE_ENV is "production",
    // then pass a runtime env that tries to turn the stub on.
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    try {
      const policy = await import("@/server/sign-in-policy");
      const authConfig = await import("@/server/auth-config");
      for (const runtimeNodeEnv of ["test", "staging", "development", undefined]) {
        const env = { ...ENV, NODE_ENV: runtimeNodeEnv, E2E_AUTH_STUB: "1" };
        expect(policy.isAuthStubEnabled(env)).toBe(false);
        const ids = authConfig.buildProviders(env).map((p) => {
          const provider = (typeof p === "function" ? p() : p) as Provider;
          return typeof provider.options?.id === "string" ? provider.options.id : provider.id;
        });
        expect(ids).toEqual(["google"]);
        const signIn = authConfig.buildAuthConfig({ env, getDb: async () => db() }).callbacks!.signIn!;
        expect(
          await signIn({
            user: { email: "stub.built.prod@properlypr.com" },
            account: { provider: "e2e-stub", type: "credentials", providerAccountId: "x" },
          } as SignInArgs),
        ).toBe("/sign-in?error=domain");
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("configures Google from GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET with hd=properlypr.com", () => {
    const [google] = providers(ENV);
    expect(google.options).toMatchObject({
      clientId: "client-id",
      clientSecret: "client-secret",
      authorization: { params: { hd: "properlypr.com" } },
    });
  });
});

type SignInArgs = Parameters<NonNullable<NonNullable<NextAuthConfig["callbacks"]>["signIn"]>>[0];

function config(env: Record<string, string | undefined> = ENV) {
  const callbacks = buildAuthConfig({ env, getDb: async () => db() }).callbacks!;
  return {
    signIn: (args: Partial<SignInArgs>) => callbacks.signIn!({ user: {}, ...args } as SignInArgs),
    jwt: callbacks.jwt!,
  };
}

const googleAccount = { provider: "google", type: "oidc", providerAccountId: "1" } as const;

async function userCount() {
  const result = await db().execute<{ n: number }>(sql`select count(*)::int as n from users`);
  return result.rows[0].n;
}

describe("signIn callback", () => {
  it("refuses a gmail.com Google account with the domain message and creates no user", async () => {
    const before = await userCount();
    const result = await config().signIn({
      account: googleAccount,
      profile: { email: "someone@gmail.com", email_verified: true },
    });
    expect(result).toBe("/sign-in?error=domain");
    expect(await userCount()).toBe(before);
  });

  it("refuses a properlypr.com address without the Workspace hd claim", async () => {
    const result = await config().signIn({
      account: googleAccount,
      profile: { email: "rep@properlypr.com", email_verified: true },
    });
    expect(result).toBe("/sign-in?error=domain");
  });

  it("accepts a Workspace account and creates a pending rep", async () => {
    const result = await config().signIn({
      account: googleAccount,
      profile: { email: "first.rep@properlypr.com", email_verified: true, hd: "properlypr.com" },
    });
    expect(result).toBe(true);
    const [row] = await db().select().from(users).where(eq(users.email, "first.rep@properlypr.com"));
    expect(row).toMatchObject({ role: "rep", status: "pending" });
  });

  it("accepts an initial admin as an approved admin", async () => {
    const result = await config().signIn({
      account: googleAccount,
      profile: { email: "waleed@properlypr.com", email_verified: true, hd: "properlypr.com" },
    });
    expect(result).toBe(true);
    const [row] = await db().select().from(users).where(eq(users.email, "waleed@properlypr.com"));
    expect(row).toMatchObject({ role: "admin", status: "approved" });
  });

  it("refuses a disabled user", async () => {
    await db().insert(users).values({ email: "gone@properlypr.com", status: "disabled" });
    const result = await config().signIn({
      account: googleAccount,
      profile: { email: "gone@properlypr.com", email_verified: true, hd: "properlypr.com" },
    });
    expect(result).toBe("/sign-in?error=disabled");
  });

  it("refuses an unknown provider", async () => {
    const result = await config().signIn({
      account: { provider: "github", type: "oauth", providerAccountId: "1" },
      profile: { email: "rep@properlypr.com", email_verified: true, hd: "properlypr.com" },
    });
    expect(result).toBe("/sign-in?error=domain");
  });

  it("refuses the test stub in production even if a request names it", async () => {
    const before = await userCount();
    const result = await config({ ...ENV, NODE_ENV: "production", E2E_AUTH_STUB: "1" }).signIn({
      account: { provider: "e2e-stub", type: "credentials", providerAccountId: "x" },
      user: { email: "stub.prod@properlypr.com" },
    });
    expect(result).toBe("/sign-in?error=domain");
    expect(await userCount()).toBe(before);
  });

  it("runs stub sign-ins through the same domain check", async () => {
    const stubEnv = { ...ENV, E2E_AUTH_STUB: "1" };
    const stub = { provider: "e2e-stub", type: "credentials", providerAccountId: "x" } as const;
    expect(await config(stubEnv).signIn({ account: stub, user: { email: "someone@gmail.com" } })).toBe(
      "/sign-in?error=domain",
    );
    expect(
      await config(stubEnv).signIn({ account: stub, user: { email: "stub.rep@properlypr.com" } }),
    ).toBe(true);
  });
});

describe("jwt callback", () => {
  it("puts the users.id in the token at sign-in", async () => {
    const [row] = await db().insert(users).values({ email: "token@properlypr.com" }).returning();
    const token = await config().jwt({
      token: { email: "Token@properlypr.com", sub: "google-sub" },
      user: { email: "token@properlypr.com" },
      account: googleAccount,
    });
    expect(token).toMatchObject({ sub: row.id, uid: row.id, email: "token@properlypr.com" });
  });

  it("issues no session when there is no user row", async () => {
    const token = await config().jwt({
      token: { email: "missing@properlypr.com" },
      user: { email: "missing@properlypr.com" },
      account: googleAccount,
    });
    expect(token).toBeNull();
  });

  it("leaves the token alone on ordinary requests", async () => {
    const token = { uid: "abc", email: "x@properlypr.com" };
    expect(await config().jwt({ token, user: {}, account: null })).toBe(token);
  });
});
