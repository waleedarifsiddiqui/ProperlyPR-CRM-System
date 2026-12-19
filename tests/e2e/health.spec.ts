import { expect, test } from "@playwright/test";

// The e2e server runs on a fresh in-memory PGlite database, migrated on
// first use. This proves the app itself can open and query it.
test("the health check reaches the database", async ({ request }) => {
  const response = await request.get("/api/health");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(await response.json()).toEqual({ status: "ok" });
});
