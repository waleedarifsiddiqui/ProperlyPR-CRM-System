import { expect, test as setup, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import {
  devicePage,
  ensureSharedSenderUser,
  fakeGoogleState,
  NOT_CONNECTED,
  ONLY_HUNZA,
  SHARED_EMAIL,
  SHARED_FROM,
  type DeviceKind,
} from "./helpers/shared-mailbox";

/**
 * Unit 2.15, the shared sender (docs/done/shared-sender.md), part 1: before
 * any email test runs (the phone and desktop projects depend on this one,
 * playwright.config.ts), on a phone and on a desktop, against the fake Google.
 *
 * - Nothing connected yet: nobody can send. A rep's compose panel says
 *   "hunza.k@properlypr.com is not connected" and has no Send; a rep's
 *   Settings has nothing about Gmail and no Connect; another admin's Settings
 *   says it isn't connected and that only hunza.k@properlypr.com can connect
 *   it, with no Connect; Settings → Users says it once. A rep or another
 *   admin going to the connect address is refused before Google is asked.
 * - hunza.k@properlypr.com (an approved admin, as in production) picks
 *   another Google account: refused, the grant revoked, nothing stored.
 * - hunza.k@properlypr.com connects on Settings: Google is asked for
 *   gmail.send (and, unit 5.4, gmail.readonly) for exactly that address;
 *   everyone sees it connected, and Settings says replies are read.
 *
 * The mailbox stays connected for the email tests; shared-mailbox.teardown.ts
 * disconnects it after them.
 */

setup.describe.configure({ mode: "serial" });

const KINDS: DeviceKind[] = ["phone", "desktop"];

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

function card(page: Page): Locator {
  return page.locator("section[data-shared-mailbox]");
}

async function openSettings(page: Page) {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

setup("before it is connected nobody can send, reps see nothing about Gmail on Settings, other admins are told who can connect", async ({ page, browser }) => {
  setup.setTimeout(180_000);
  await ensureSharedSenderUser(page.request);
  const tag = `Shm${letters()}`;
  const rep = `mail.shared.${letters(6)}@properlypr.com`;
  expect((await page.request.post("/api/test/users", { data: { email: rep, role: "rep", status: "approved" } })).ok()).toBe(true);
  const fixture = await page.request.post("/api/test/fixtures", {
    data: { name: `${tag} Shared`, repEmail: rep, email: `e2e.shared.${tag}@example.org`.toLowerCase(), phone: null, status: "interested" },
  });
  expect(fixture.ok()).toBe(true);
  const lead = (await fixture.json()) as { leadId: string; organizationId: string; name: string };
  const asked = async () => (await fakeGoogleState(page.request)).requests.filter((r) => r.path === "o/oauth2/v2/auth").length;

  for (const kind of KINDS) {
    // A rep: nothing about Gmail on Settings; the compose panel says it isn't connected and has no Send.
    const repSide = await devicePage(browser, kind);
    try {
      const p = repSide.page;
      await signInAs(p, rep);
      await expect(p).toHaveURL(/\/today$/);
      await openSettings(p);
      await expect(p.locator("[data-shared-mailbox]")).toHaveCount(0);
      await expect(p.locator('a[href^="/api/gmail/connect"]')).toHaveCount(0);
      await expect(p.getByRole("main").getByRole("button", { name: /connect/i })).toHaveCount(0);
      await expect(p.getByRole("main")).not.toContainText(/gmail|mailbox/i);
      await expectNoHorizontalOverflow(p);

      await p.goto(`/organizations/${lead.organizationId}`);
      await expect(p.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
      await expect(async () => {
        await p.locator("[data-email-compose]").first().click({ timeout: 2_000 });
        await expect(composer(p)).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await expect(composer(p).locator("[data-email-from-line]")).toHaveText(SHARED_FROM);
      await expect(composer(p).locator('[data-email-gmail="not-connected"]')).toBeVisible();
      await expect(composer(p).locator('[data-email-status="bad"]')).toContainText(NOT_CONNECTED);
      await expect(composer(p).locator('[data-email-status="bad"]')).toContainText(ONLY_HUNZA);
      await expect(composer(p).locator("[data-email-send]")).toHaveCount(0);
      await expect(composer(p).getByRole("button", { name: /connect/i })).toHaveCount(0);
      await expectNoHorizontalOverflow(p);

      // Going to the connect address by hand is refused before Google is asked.
      const before = await asked();
      await p.goto("/api/gmail/connect?returnTo=%2Fsettings");
      await expect(p).toHaveURL(/\/settings$/);
      await expect(toasts(p)).toContainText(`Only ${SHARED_EMAIL} can connect the CRM's mailbox`);
      expect(await asked()).toBe(before);
    } finally {
      await repSide.context.close();
    }

    // Another admin: the state, who can connect it, and no Connect; Users says it once.
    const adminSide = await devicePage(browser, kind);
    try {
      const p = adminSide.page;
      await signInAs(p, E2E_ADMIN_EMAIL);
      await expect(p).toHaveURL(/\/today$/);
      await openSettings(p);
      await expect(card(p)).toHaveAttribute("data-shared-mailbox", "not-connected");
      await expect(card(p).locator("[data-shared-mailbox-status]")).toContainText(NOT_CONNECTED);
      await expect(card(p).locator("[data-shared-mailbox-status]")).toContainText(ONLY_HUNZA);
      await expect(card(p)).toContainText(SHARED_FROM);
      await expect(card(p).locator("[data-shared-mailbox-connect]")).toHaveCount(0);
      await expect(card(p).getByRole("button")).toHaveCount(0);
      await expect(card(p).locator("[data-old-grants-note]")).toContainText("myaccount.google.com/permissions");
      await expectNoHorizontalOverflow(p);

      const before = await asked();
      await p.goto("/api/gmail/connect?returnTo=%2Fsettings");
      await expect(p).toHaveURL(/\/settings$/);
      await expect(toasts(p)).toContainText(`Only ${SHARED_EMAIL} can connect the CRM's mailbox`);
      expect(await asked()).toBe(before);

      await p.goto("/settings/users");
      await expect(p.locator('p[data-shared-mailbox="not-connected"]')).toContainText(NOT_CONNECTED);
      await expect(p.locator("[data-gmail-status]")).toHaveCount(0);
      await expectNoHorizontalOverflow(p);
    } finally {
      await adminSide.context.close();
    }
  }
});

setup("hunza.k@properlypr.com connects the shared mailbox on Settings; another Google account is refused", async ({ browser }) => {
  setup.setTimeout(150_000);

  // On a phone, hunza.k picks another properlypr.com account on Google's screen: refused, nothing stored.
  const phone = await devicePage(browser, "phone");
  try {
    const p = phone.page;
    await ensureSharedSenderUser(p.request);
    await signInAs(p, SHARED_EMAIL);
    await expect(p).toHaveURL(/\/today$/);
    await openSettings(p);
    await expect(card(p)).toHaveAttribute("data-shared-mailbox", "not-connected");
    await expect(card(p).locator("[data-shared-mailbox-status]")).toContainText(NOT_CONNECTED);
    await expect(card(p).locator("[data-shared-mailbox-status]")).not.toContainText(ONLY_HUNZA);
    await expectNoHorizontalOverflow(p);

    const other = `someone.else.${letters()}@properlypr.com`;
    expect((await p.request.post("/api/test/google/test/consent", { data: { loginHint: SHARED_EMAIL, as: other } })).ok()).toBe(true);
    await card(p).locator("[data-shared-mailbox-connect]").click();
    await expect(p).toHaveURL(/\/settings$/, { timeout: 30_000 });
    await expect(toasts(p)).toContainText(`That wasn't ${SHARED_EMAIL}.`);
    await expect(card(p)).toHaveAttribute("data-shared-mailbox", "not-connected");
    await expectNoHorizontalOverflow(p);
    const state = await fakeGoogleState(p.request);
    const others = state.grants.filter((g) => g.email === other);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((g) => g.revoked)).toBe(true);
  } finally {
    await phone.context.close();
  }

  // On a desktop, hunza.k connects: Google is asked for gmail.send, offline and incrementally, for exactly that address.
  const desktop = await devicePage(browser, "desktop");
  try {
    const p = desktop.page;
    await signInAs(p, SHARED_EMAIL);
    await expect(p).toHaveURL(/\/today$/);
    await openSettings(p);
    await card(p).locator("[data-shared-mailbox-connect]").click();
    await expect(p).toHaveURL(/\/settings$/, { timeout: 30_000 });
    await expect(toasts(p)).toContainText(`${SHARED_EMAIL} is connected`);
    await expect(card(p)).toHaveAttribute("data-shared-mailbox", "connected");
    await expect(card(p).getByRole("button", { name: `Disconnect ${SHARED_EMAIL}` })).toBeVisible();
    await expectNoHorizontalOverflow(p);

    const state = await fakeGoogleState(p.request);
    const asked = state.requests.filter((r) => r.path === "o/oauth2/v2/auth");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((r) => r.params.login_hint === SHARED_EMAIL)).toBe(true);
    expect(asked[asked.length - 1].params).toMatchObject({
      access_type: "offline",
      include_granted_scopes: "true",
      hd: "properlypr.com",
      code_challenge_method: "S256",
      redirect_uri: "http://localhost:3100/api/auth/callback/google",
    });
    // Unit 5.4 (email-replies.md rule 1): the one connection asks for reading too.
    expect(asked[asked.length - 1].params.scope.split(" ")).toEqual([
      "openid",
      "email",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.readonly",
    ]);
    // Settings: replies are read from this inbox.
    await expect(card(p).locator('[data-inbox-reading="on"]')).toBeVisible();
    await expect(card(p).locator("[data-inbox-last-checked]")).toBeVisible();
    expect(asked[asked.length - 1].params.state).toMatch(/^gmail\./);
    expect(state.grants.filter((g) => g.email === SHARED_EMAIL && !g.revoked)).toHaveLength(1);
  } finally {
    await desktop.context.close();
  }

  // Everyone else sees it connected; only hunza.k is offered Disconnect.
  for (const kind of KINDS) {
    const adminSide = await devicePage(browser, kind);
    try {
      const p = adminSide.page;
      await signInAs(p, E2E_ADMIN_EMAIL);
      await expect(p).toHaveURL(/\/today$/);
      await openSettings(p);
      await expect(card(p)).toHaveAttribute("data-shared-mailbox", "connected");
      await expect(card(p)).toContainText(`Only ${SHARED_EMAIL} can connect or disconnect it.`);
      await expect(card(p).getByRole("button")).toHaveCount(0);
      await expectNoHorizontalOverflow(p);
      await p.goto("/settings/users");
      await expect(p.locator('p[data-shared-mailbox="connected"]')).toContainText(SHARED_FROM);
      await expectNoHorizontalOverflow(p);
    } finally {
      await adminSide.context.close();
    }
  }
});
