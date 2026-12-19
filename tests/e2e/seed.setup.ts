import { expect, test as setup } from "@playwright/test";

setup("load the mock data", async ({ request }) => {
  const response = await request.post("/api/test/seed");
  expect(response.ok(), await response.text()).toBe(true);
  const summary = (await response.json()) as { organizations: number; leads: number };
  expect(summary.organizations).toBeGreaterThanOrEqual(60);
  expect(summary.leads).toBeGreaterThanOrEqual(60);
});
