/**
 * Test-only route handlers (`/api/test/*`), used by the Playwright suite to
 * seed its in-memory database and create a lead of its own for each test.
 *
 * Same guard as the sign-in stub (src/server/sign-in-policy.ts): the direct
 * `process.env.NODE_ENV` read below is replaced by a literal when Next.js
 * compiles, so in a `next build` this is the constant `false` and no runtime
 * variable can turn the routes on. Outside production they also need
 * E2E_TEST_ROUTES=1, which only playwright.config.ts sets.
 */
const BUILT_FOR_DEV_OR_TEST =
  process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

type Env = Partial<Record<string, string | undefined>>;

export function areTestRoutesEnabled(env: Env = process.env): boolean {
  return BUILT_FOR_DEV_OR_TEST && env.NODE_ENV !== "production" && env.E2E_TEST_ROUTES === "1";
}

/** What a disabled test route answers: as if it didn't exist. */
export function testRouteNotFound(): Response {
  return new Response("Not found", { status: 404 });
}
