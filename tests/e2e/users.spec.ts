import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, pendingEmail, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Settings → Users (unit 1.3): approvals, adding people, disabling, the
 * pending badge and the "admins only" page, on a phone and on desktop.
 *
 * People are created through the test-only POST /api/test/users
 * (src/app/api/test/users/route.ts) with addresses unique to each test, so
 * parallel tests never act on the same account.
 */

const REFUSED = "Only properlypr.com Google Workspace accounts can sign in.";
const DISABLED = "Your account has been disabled. Ask an admin if you need access again.";

function uniqueEmail(testInfo: TestInfo, label: string): string {
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  return `e2e.${label}.${testInfo.project.name}.${suffix}@properlypr.com`;
}

async function createUser(
  page: Page,
  body: { email: string; name: string; role?: "admin" | "rep"; status?: "pending" | "approved" | "disabled" },
) {
  const response = await page.request.post("/api/test/users", { data: body });
  expect(response.ok(), `user ${body.email}`).toBe(true);
  return (await response.json()) as { id: string; email: string };
}

async function serverPendingCount(page: Page): Promise<number> {
  const response = await page.request.get("/api/test/users");
  return ((await response.json()) as { pendingCount: number }).pendingCount;
}

/** Signs a person in, in a browser session of their own. */
async function personIn(browser: Browser, email: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signInAs(page, email);
  return { context, page };
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** The number Today's "waiting for approval" notice shows (0 when it's gone). */
async function todayPendingCount(page: Page): Promise<number> {
  const count = page.getByRole("complementary", { name: "Waiting for approval" }).locator("[data-pending-count]");
  if ((await count.count()) === 0) return 0;
  return Number(await count.getAttribute("data-pending-count"));
}

/** The sidebar badge on Settings (in the drawer on a phone; read even when hidden). */
async function sidebarBadge(page: Page): Promise<number> {
  const badge = page.locator("[data-pending-badge]").first();
  if ((await badge.count()) === 0) return 0;
  return Number(await badge.getAttribute("data-pending-badge"));
}

/** The name the test sign-in gives a person (the part of the address before @). */
function nameFor(email: string): string {
  return email.split("@")[0];
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

async function openRowMenu(page: Page, email: string, name: string) {
  const row = page.locator(`[data-user-row="${email}"]`);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: `Actions for ${name}` }).click();
  const menu = page.getByRole("menu", { name: `Actions for ${name}` });
  await expect(menu).toBeVisible();
  return menu;
}

test.describe("approving a sign-up", () => {
  test("the person moves on to Today by themselves, and admins' pending counts drop live", async ({
    page,
    browser,
  }, testInfo) => {
    // Someone new signs up and waits.
    const email = pendingEmail(`${testInfo.project.name}-approve`);
    const newcomer = await personIn(browser, email);
    try {
      await expect(newcomer.page).toHaveURL(/\/pending$/);
      await expect(newcomer.page.getByRole("status").filter({ hasText: "moves on by itself" })).toBeVisible();

      // A second admin watches Today, which must not reload.
      const watcher = await browser.newContext();
      try {
        const today = await watcher.newPage();
        await signInAsAdmin(today);
        await waitForLive(today);
        await expect.poll(() => todayPendingCount(today)).toBeGreaterThan(0);
        await today.evaluate(() => ((window as unknown as { __noReload?: boolean }).__noReload = true));

        // The admin approves them on Settings → Users.
        await signInAsAdmin(page);
        await page.goto("/settings/users");
        await expect(page.getByRole("heading", { level: 1, name: "Users" })).toBeVisible();
        const entry = page.locator(`[data-pending-user="${email}"]`);
        await expect(entry).toBeVisible();
        await expect(entry).toContainText("First signed in");
        await entry.getByRole("button", { name: "Approve as rep" }).click();
        await expect(toasts(page)).toContainText("Approved");
        await expect(entry).toHaveCount(0);
        await expect(page.locator(`[data-user-row="${email}"]`)).toContainText("Rep");
        await expect(page.getByRole("list", { name: "User history" })).toContainText("approved");

        // The newcomer's waiting page moves on without them doing anything.
        await expect(newcomer.page).toHaveURL(/\/today$/, { timeout: 20_000 });
        await expect(newcomer.page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();

        // The watching admin's counts follow the server, without a reload.
        await expect.poll(async () => (await todayPendingCount(today)) === (await serverPendingCount(page))).toBe(true);
        await expect.poll(async () => (await sidebarBadge(today)) === (await serverPendingCount(page))).toBe(true);
        expect(await today.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
        await expectNoHorizontalOverflow(page);
      } finally {
        await watcher.close();
      }
    } finally {
      await newcomer.context.close();
    }
  });

  test("a new sign-up appears on an admin's open Users page and badge without a reload", async ({
    page,
    browser,
  }, testInfo) => {
    await signInAsAdmin(page);
    await page.goto("/settings/users");
    await expect(page.getByRole("heading", { level: 1, name: "Users" })).toBeVisible();
    await waitForLive(page);
    await page.evaluate(() => ((window as unknown as { __noReload?: boolean }).__noReload = true));

    const email = pendingEmail(`${testInfo.project.name}-badge`);
    const newcomer = await personIn(browser, email);
    try {
      await expect(newcomer.page).toHaveURL(/\/pending$/);
      // Other tests sign people up and approve them in parallel, so compare
      // with the server rather than with a number read earlier.
      await expect(page.locator(`[data-pending-user="${email}"]`)).toBeVisible();
      await expect.poll(async () => (await sidebarBadge(page)) === (await serverPendingCount(page))).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
    } finally {
      await newcomer.context.close();
    }
  });
});

test.describe("admins only", () => {
  test("a rep who opens Settings → Users gets the admins-only page", async ({ page }, testInfo) => {
    const email = uniqueEmail(testInfo, "rep");
    await createUser(page, { email, name: "Rhea Rep" });
    await signInAs(page, email);
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.getByRole("complementary", { name: "Waiting for approval" })).toHaveCount(0);

    await page.goto("/settings");
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(page.getByText("Admins only. Ask an admin")).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.goto("/settings/users");
    await expect(page.getByRole("heading", { level: 2, name: "Admins only" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add user" })).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Waiting for approval" })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });
});

test.describe("disabling someone", () => {
  test("their open screen signs out at once, and the app stays closed to them", async ({ page, browser }, testInfo) => {
    const email = uniqueEmail(testInfo, "leaver");
    // Signing in renames them: the test sign-in uses the address as the name.
    const name = nameFor(email);
    await createUser(page, { email, name });
    const person = await personIn(browser, email);
    try {
      await expect(person.page).toHaveURL(/\/today$/);
      await waitForLive(person.page);

      await signInAsAdmin(page);
      await page.goto("/settings/users");
      const menu = await openRowMenu(page, email, name);
      await expectNoHorizontalOverflow(page);
      await menu.getByRole("menuitem", { name: "Disable…" }).click();
      const dialog = page.getByRole("dialog", { name: `Disable ${name}?` });
      await dialog.getByLabel(/Reason/).fill("Left the team");
      await dialog.getByRole("button", { name: "Disable" }).click();
      await expect(toasts(page)).toContainText(`Disabled ${name}.`);
      await expect(page.locator(`[data-user-row="${email}"] [data-cell="access"]`)).toContainText("Disabled");
      await expect(page.locator(`[data-user-row="${email}"] [data-cell="access"]`)).toContainText("Left the team");

      // Their open page is signed out without them clicking anything.
      await expect(person.page).toHaveURL(/\/sign-in\?error=disabled$/, { timeout: 20_000 });
      await expect(person.page.getByRole("main").getByRole("alert")).toHaveText(DISABLED);
      await person.page.goto("/today");
      await expect(person.page).toHaveURL(/\/sign-in$/);
    } finally {
      await person.context.close();
    }
  });

  test("someone disabled while away lands on /sign-in with the message on their next navigation", async ({
    page,
    browser,
  }, testInfo) => {
    const email = uniqueEmail(testInfo, "away");
    const name = nameFor(email);
    await createUser(page, { email, name });
    const person = await personIn(browser, email);
    try {
      await expect(person.page).toHaveURL(/\/today$/);
      // Away from the app: no open screen to notice the change.
      await person.page.goto("about:blank");

      await signInAsAdmin(page);
      await page.goto("/settings/users");
      const menu = await openRowMenu(page, email, name);
      await menu.getByRole("menuitem", { name: "Disable…" }).click();
      await page.getByRole("dialog", { name: `Disable ${name}?` }).getByRole("button", { name: "Disable" }).click();
      await expect(toasts(page)).toContainText(`Disabled ${name}.`);

      await person.page.goto("/organizations");
      await expect(person.page).toHaveURL(/\/sign-in\?error=disabled$/);
      await expect(person.page.getByRole("main").getByRole("alert")).toHaveText(DISABLED);
      await expectNoHorizontalOverflow(person.page);
      // Signed out for good: the cookie is gone.
      await person.page.goto("/today");
      await expect(person.page).toHaveURL(/\/sign-in$/);
    } finally {
      await person.context.close();
    }
  });

  test("a disabled person's leftover session is cleared when they open /sign-in", async ({ page, browser }, testInfo) => {
    const email = uniqueEmail(testInfo, "stale");
    await createUser(page, { email, name: "Stella Stale" });
    const person = await personIn(browser, email);
    try {
      await expect(person.page).toHaveURL(/\/today$/);
      await person.page.goto("about:blank");
      await createUser(page, { email, name: "Stella Stale", status: "disabled" });

      await person.page.goto("/sign-in");
      await expect(person.page).toHaveURL(/\/sign-in\?error=disabled$/);
      await expect(person.page.getByRole("main").getByRole("alert")).toHaveText(DISABLED);
      const cookies = await person.context.cookies();
      expect(cookies.filter((c) => c.name.includes("session-token"))).toHaveLength(0);
    } finally {
      await person.context.close();
    }
  });
});

test.describe("adding a user", () => {
  test("refuses a gmail.com address with a visible error; a properlypr.com address gets straight in", async ({
    page,
    browser,
  }, testInfo) => {
    await signInAsAdmin(page);
    await page.goto("/settings/users");
    await page.getByRole("button", { name: "Add user" }).click();
    const dialog = page.getByRole("dialog", { name: "Add user" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Email").fill("someone@gmail.com");
    await dialog.getByRole("button", { name: "Add user" }).click();
    await expect(dialog.getByRole("alert")).toHaveText(REFUSED);
    await expectNoHorizontalOverflow(page);

    const email = uniqueEmail(testInfo, "hire");
    await dialog.getByLabel("Email").fill(email);
    await dialog.getByLabel("Rep").check();
    await dialog.getByRole("button", { name: "Add user" }).click();
    await expect(dialog).toBeHidden();
    await expect(toasts(page)).toContainText(`Added ${email} as a rep.`);
    await expect(page.locator(`[data-user-row="${email}"]`)).toContainText("Not signed in yet");

    // Their first sign-in skips the queue.
    const hire = await personIn(browser, email);
    try {
      await expect(hire.page).toHaveURL(/\/today$/);
    } finally {
      await hire.context.close();
    }
  });
});

test.describe("permissions", () => {
  test("letting a rep assign reps shows them the Assign rep action", async ({ page, browser }, testInfo) => {
    const email = uniqueEmail(testInfo, "assigner");
    const name = `Ari ${testInfo.project.name}`;
    await createUser(page, { email, name });

    await signInAsAdmin(page);
    await page.goto("/settings/users");
    const menu = await openRowMenu(page, email, name);
    await menu.getByRole("menuitem", { name: "Allow assigning reps" }).click();
    await expect(toasts(page)).toContainText(`${name} can now assign reps.`);
    await expect(page.locator(`[data-user-row="${email}"] [data-cell="role"]`)).toContainText("Can assign reps");

    const rep = await personIn(browser, email);
    try {
      await expect(rep.page).toHaveURL(/\/today$/);
      await rep.page.goto("/organizations?rep=unassigned");
      await rep.page.getByRole("checkbox", { name: /^Select (?!all)/ }).first().check();
      await expect(rep.page.getByRole("button", { name: "Assign rep" })).toBeVisible();
      await expectNoHorizontalOverflow(rep.page);
    } finally {
      await rep.context.close();
    }
  });
});

test.describe("fits the screen", () => {
  test("/settings and /settings/users don't scroll sideways, even with a row menu open", async ({ page }, testInfo) => {
    const email = uniqueEmail(testInfo, "menu");
    const name = `Mo ${testInfo.project.name}`;
    await createUser(page, { email, name });
    await signInAsAdmin(page);

    await page.goto("/settings");
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Users/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.goto("/settings/users");
    await expect(page.getByRole("heading", { level: 1, name: "Users" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const menu = await openRowMenu(page, email, name);
    await expectNoHorizontalOverflow(page);
    const box = await menu.boundingBox();
    const width = page.viewportSize()!.width;
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(page.getByRole("button", { name: `Actions for ${name}` })).toBeFocused();
  });
});
