import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { callCompletedBody, callUpdatedBody, justCallHeaders } from "../helpers/justcall";
import { signInAsAdmin } from "./helpers/auth";
import { E2E_JUSTCALL_SECRET, E2E_JUSTCALL_WEBHOOK_URL } from "./helpers/accounts";

/**
 * The JustCall webhook (unit 2.1), against the test server on port 3100.
 *
 * Done rule (docs/done/justcall-sync.md, rule 1): "When a rep sets a
 * disposition in JustCall, the lead's status in the CRM changes instantly once
 * JustCall sends the update, with no manual refresh needed." The test posts
 * signed JustCall deliveries the way JustCall does (no session; the helper
 * signs with the documented scheme) while another browser session has the
 * lead's table open, and the row's status changes without a reload.
 */

const WEBHOOK = "/api/justcall/webhook";
const delivery = { secret: E2E_JUSTCALL_SECRET, webhookUrl: E2E_JUSTCALL_WEBHOOK_URL };

function letters(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function uniqueName(testInfo: TestInfo, label: string): string {
  return `E2E ${label} ${testInfo.project.name} ${letters(10)}`;
}

/** A ten-digit number no seeded lead has. */
function uniquePhone(): string {
  return `31277${String(Math.floor(Math.random() * 100_000)).padStart(5, "0")}`;
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

test("a disposition set in JustCall changes the lead's status on an open table without a reload", async ({
  browser,
  playwright,
  baseURL,
}, testInfo) => {
  const name = uniqueName(testInfo, "JustCall");
  const phone = uniquePhone();

  // A rep's screen: another browser session with the lead's table open.
  const watcher = await browser.newContext();
  // JustCall: a plain HTTP client with no cookies and no session.
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const page = await watcher.newPage();
    await signInAsAdmin(page);
    const fixture = await page.request.post("/api/test/fixtures", { data: { name, status: "new", phone } });
    expect(fixture.ok()).toBe(true);
    const { leadId } = (await fixture.json()) as { leadId: string };

    await page.goto(`/organizations?q=${encodeURIComponent(name)}`);
    const status = page.locator(`[data-lead-row="${leadId}"]`).locator('[data-cell="status"]');
    await expect(status).toHaveText("New");
    await waitForLive(page);
    await page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });

    const callId = Math.floor(Math.random() * 1e9);
    const completed = callCompletedBody(E2E_JUSTCALL_WEBHOOK_URL, { id: callId, contactNumber: `1${phone}` });
    const response1 = await justcall.post(WEBHOOK, { headers: justCallHeaders(completed.type, delivery), data: completed });
    expect(response1.status()).toBe(200);

    const updated = callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id: callId, disposition: "Meeting booked", notes: "Tuesday 10am." });
    const response2 = await justcall.post(WEBHOOK, { headers: justCallHeaders(updated.type, delivery), data: updated });
    expect(response2.status()).toBe(200);
    expect(await response2.json()).toMatchObject({ ok: true, outcome: "processed" });

    // The open table changes by itself.
    await expect(status).toHaveText("Meeting booked");
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true), "the page was reloaded").toBe(true);

    // Today's "What changed" names JustCall as the author of the change.
    const today = await watcher.newPage();
    await today.goto("/today");
    const change = today
      .getByRole("list", { name: "Changes today" })
      .getByRole("listitem")
      .filter({ hasText: name })
      .filter({ hasText: "moved" });
    await expect(change).toContainText(`JustCall moved ${name} to Meeting booked`);

    // The same delivery again changes nothing and is still answered 200.
    const again = await justcall.post(WEBHOOK, { headers: justCallHeaders(updated.type, delivery), data: updated });
    expect(again.status()).toBe(200);
    expect(await again.json()).toMatchObject({ duplicate: true });
  } finally {
    await justcall.dispose();
    await watcher.close();
  }
});

test("the webhook refuses unsigned and wrongly signed deliveries", async ({ playwright, baseURL }) => {
  const justcall = await playwright.request.newContext({ baseURL });
  try {
    const body = callUpdatedBody(E2E_JUSTCALL_WEBHOOK_URL, { id: 1, disposition: "Interested" });
    const unsigned = await justcall.post(WEBHOOK, { data: body });
    expect(unsigned.status()).toBe(401);
    const wrong = await justcall.post(WEBHOOK, { headers: justCallHeaders(body.type, { ...delivery, signWith: "guess" }), data: body });
    expect(wrong.status()).toBe(401);
  } finally {
    await justcall.dispose();
  }
});
