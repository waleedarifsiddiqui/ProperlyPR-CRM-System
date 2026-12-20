import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.5: the N8N endpoint and Settings → N8N, on a phone and on desktop.
 *
 * - An admin creates a key for a workflow on the settings screen; the key is
 *   shown once; nothing scrolls sideways at any step.
 * - A push with that key (a plain HTTP request with no session, as N8N sends
 *   it) lands as a note on the organization's timeline by "N8N (workflow)".
 * - After the admin revokes the key, a push with it is refused (401) and the
 *   refusal shows in the latest pushes.
 * - A rep can't open the key screen.
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function suffix(testInfo: TestInfo): string {
  return `${testInfo.project.name} ${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

async function fixture(page: Page, name: string): Promise<Fixture> {
  const response = await page.request.post("/api/test/fixtures", { data: { name, status: "new" } });
  expect(response.ok()).toBe(true);
  return (await response.json()) as Fixture;
}

test("an admin creates a key, N8N's push lands on the timeline as N8N (workflow), and a revoked key is refused", async ({
  page,
  request: n8n,
}, testInfo) => {
  const workflow = `E2E research ${suffix(testInfo)}`;
  const org = await fixture(page, `N8N Target ${suffix(testInfo)}`);

  await signInAsAdmin(page);
  await page.goto("/settings");
  await page.getByRole("link", { name: /^N8N/ }).click();
  await expect(page).toHaveURL(/\/settings\/n8n$/);
  await expect(page.getByRole("heading", { level: 1, name: "N8N" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Create the key: the whole key is shown once.
  await page.getByRole("button", { name: "New key" }).click();
  const create = page.getByRole("dialog", { name: "New N8N key" });
  await create.getByLabel("Workflow name").fill(workflow);
  await expectNoHorizontalOverflow(page);
  await create.getByRole("button", { name: "Create key" }).click();
  const shown = page.getByRole("dialog", { name: `Key for ${workflow}` });
  const secret = (await shown.locator("[data-n8n-secret]").textContent())?.trim() ?? "";
  expect(secret).toMatch(/^n8n_[A-Za-z0-9_-]{43}$/);
  await expect(shown.getByRole("button", { name: "Copy key" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shown.getByRole("button", { name: "Done" }).click();
  await expect(shown).toHaveCount(0);
  const row = page.locator(`[data-n8n-key="${workflow}"]`);
  await expect(row).toContainText(secret.slice(0, 12));
  await expect(row).toContainText("Never used");
  await expect(page.locator("[data-n8n-secret]")).toHaveCount(0);
  await expect(page.getByText(secret)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // N8N pushes a note: no session (the request fixture has no cookies), only the key.
  const pushed = await n8n.post("/api/n8n/push", {
    headers: { Authorization: `Bearer ${secret}` },
    data: { kind: "note", organization: { id: org.organizationId }, title: "Board news", text: "Named a new board chair." },
  });
  expect(pushed.status()).toBe(200);
  expect(await pushed.json()).toMatchObject({ ok: true, kind: "note", organizationId: org.organizationId, review: [] });

  // A message asking for anything Rule 1 forbids is refused and names the field.
  const forbidden = await n8n.post("/api/n8n/push", {
    headers: { Authorization: `Bearer ${secret}` },
    data: { kind: "note", organization: { id: org.organizationId }, text: "x", status: "interested" },
  });
  expect(forbidden.status()).toBe(422);
  expect(await forbidden.json()).toMatchObject({ ok: false, error: "not_allowed", fields: ["status"] });

  await page.goto(`/organizations/${org.organizationId}`);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`N8N (${workflow}) added a note`);
  await expect(timeline).toContainText("Board news");
  await expect(timeline).toContainText("Named a new board chair.");
  await expectNoHorizontalOverflow(page);

  // Revoke it, with a confirmation.
  await page.goto("/settings/n8n");
  await expect(row).not.toContainText("Never used");
  await row.getByRole("button", { name: `Revoke the key for ${workflow}` }).click();
  const confirm = page.getByRole("dialog", { name: `Revoke the key for ${workflow}?` });
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "Revoke key" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Revoked keys" }).locator(`[data-n8n-key="${workflow}"]`)).toContainText("Revoked");
  await expect(page.getByRole("list", { name: "Active keys" }).locator(`[data-n8n-key="${workflow}"]`)).toHaveCount(0);

  const refused = await n8n.post("/api/n8n/push", {
    headers: { Authorization: `Bearer ${secret}` },
    data: { kind: "note", organization: { id: org.organizationId }, text: "After revoking" },
  });
  expect(refused.status()).toBe(401);
  expect(await refused.json()).toMatchObject({ ok: false, error: "unauthorized" });

  await page.reload();
  const latest = page.getByRole("list", { name: "Latest pushes" });
  await expect(latest.locator("li", { hasText: workflow }).first()).toContainText("Refused (401)");
  await expectNoHorizontalOverflow(page);

  await page.goto(`/organizations/${org.organizationId}`);
  await expect(page.getByRole("list", { name: "Timeline" })).not.toContainText("After revoking");
});

test("a rep can't open the N8N key screen", async ({ page }, testInfo) => {
  const email = `e2e.n8nrep.${testInfo.project.name}.${Date.now().toString(36)}@properlypr.com`;
  const created = await page.request.post("/api/test/users", { data: { email, name: "Nina Rep" } });
  expect(created.ok()).toBe(true);
  await signInAs(page, email);
  await expect(page).toHaveURL(/\/today$/);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^N8N/ })).toHaveCount(0);

  await page.goto("/settings/n8n");
  await expect(page.getByRole("heading", { level: 2, name: "Admins only" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New key" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Latest pushes" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
