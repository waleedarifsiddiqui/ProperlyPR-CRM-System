import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * Unit 2.13, three follow-ups, on a phone and on a desktop:
 *
 * - "Check Instantly" has a cooldown (done rule phase2-followups.md 6): a
 *   second press within 30 s is refused by the server; the button shows
 *   "Check again in N s", is disabled and counts down.
 * - "Use as working email" (rule 8): on the record and in the slide-over, a
 *   lead with no working email and a published candidate offers it; one
 *   click asks first; confirming makes it the working email, and the Email and
 *   Add-to-campaign buttons appear; the timeline says who did it.
 * - The Status field's "Change status with a note" and "Mark do not call"
 *   are buttons like the rest of the site (outlined; Mark do not call red),
 *   each on one line, on the record and in the slide-over.
 *
 * Nothing scrolls sideways at any step. Instantly is the fake at
 * /api/test/instantly (playwright.config.ts).
 */

type Fixture = { leadId: string; organizationId: string; name: string };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads, which would pause these.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

/** A rep of this test's own (the test sign-in renames whoever signs in, and other tests use the seeded reps). */
async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `${label}.${testInfo.project.name}.${letters()}@properlypr.com`;
  const made = await page.request.post("/api/test/users", { data: { email, name: `Rep ${label}`, role: "rep", status: "approved" } });
  expect(made.ok()).toBe(true);
  return email;
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

/** The number in "Check again in N s". */
async function waitShown(button: Locator): Promise<number> {
  const text = (await button.textContent()) ?? "";
  const match = /^Check again in (\d+) s$/.exec(text.trim());
  expect(match, `button text "${text}"`).not.toBeNull();
  return Number(match![1]);
}

test("Check Instantly: a second press within 30 s shows the wait, and it counts down", async ({ page }, testInfo) => {
  const tag = `Cool${letters()}`;
  const repEmail = await newRep(page, testInfo, "cooldown");
  const lead = await fixture(page, {
    name: `${tag} Cooldown ${testInfo.project.name}`,
    repEmail,
    email: `e2e.cool.${tag}.${testInfo.project.name}@example.org`.toLowerCase(),
  });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);

  const conversation = page.locator(`[data-lead-conversation="${lead.leadId}"]`);
  const check = conversation.locator("[data-conversation-check]");
  await expect(check).toHaveText("Check Instantly");
  await check.click();
  await expect(toasts(page)).toContainText("Instantly has no emails with this lead in the campaigns you can see.");
  await expect(check).toHaveText("Check Instantly");
  await expect(check).toBeEnabled();

  // The second press: the server refuses it; the button waits and says so.
  await check.click();
  await expect(toasts(page)).toContainText("Instantly was checked for this lead less than 30 seconds ago.");
  await expect(check).toHaveText(/^Check again in \d+ s$/);
  await expect(check).toBeDisabled();
  const first = await waitShown(check);
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(30);
  await expectNoHorizontalOverflow(page);

  // It counts down.
  await expect.poll(async () => waitShown(check), { timeout: 5_000 }).toBeLessThan(first);
  await expect(check).toBeDisabled();
});

test("Use as working email on the record: asks first, then the Email and campaign buttons appear", async ({ page }, testInfo) => {
  const tag = `Prom${letters()}`;
  const repEmail = await newRep(page, testInfo, "promote");
  const candidate = `info.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Promote ${testInfo.project.name}`, repEmail, email: null, publishedEmail: candidate });
  await signInAs(page, repEmail);
  await expect(page).toHaveURL(/\/today$/);
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await waitForLive(page);

  await expect(page.locator('[data-contact="published-email"]')).toHaveText(candidate);
  await expect(page.locator(`[data-email-compose="${lead.leadId}"]`)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add to Instantly campaign" })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // One click asks first; Cancel changes nothing.
  const use = page.locator("[data-promote-email]");
  await use.click();
  const confirm = page.getByRole("group", { name: `Use ${candidate} as the working email? The CRM will send to it.` });
  await expect(confirm).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('[data-contact="email"]')).toHaveCount(0);

  await use.click();
  await confirm.getByRole("button", { name: "Use as working email" }).click();
  await expect(toasts(page)).toContainText(`${candidate} is now the working email.`);
  await expect(page.locator('[data-contact="email"]')).toHaveText(candidate);
  await expect(page.locator(`[data-email-compose="${lead.leadId}"]`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Add to Instantly campaign" })).toBeVisible();
  await expect(page.locator("[data-promote-email]")).toHaveCount(0);
  // The candidate stays as it is.
  await expect(page.locator('[data-contact="published-email"]')).toHaveText(candidate);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(
    new RegExp(`Working email set from the published candidate by \\S+.*${candidate.replace(/\./g, "\\.")}`),
  );
  await expectNoHorizontalOverflow(page);
});

test("Use as working email in the slide-over", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const tag = `Proms${letters()}`;
  const candidate = `desk.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Sheet ${testInfo.project.name}`, email: null, publishedEmail: candidate });
  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await waitForLive(page);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  const contact = sheet.getByRole("region", { name: "Contact" });
  await expect(contact.locator('[data-contact="published-email"]')).toHaveText(candidate);
  await expect(contact.locator("[data-email-compose]")).toHaveCount(0);
  await contact.locator("[data-promote-email]").click();
  const confirm = sheet.getByRole("group", { name: `Use ${candidate} as the working email? The CRM will send to it.` });
  await expectNoHorizontalOverflow(page);
  await confirm.getByRole("button", { name: "Use as working email" }).click();
  await expect(toasts(page)).toContainText(`${candidate} is now the working email.`);
  await expect(contact.locator(`[data-email-compose="${lead.leadId}"]`)).toBeVisible();
  await expect(contact.getByRole("button", { name: "Add to Instantly campaign" })).toBeVisible();
  await expect(contact.locator("[data-promote-email]")).toHaveCount(0);
  await expect(sheet.getByRole("list", { name: "Timeline" })).toContainText("Working email set from the published candidate by");
  await expectNoHorizontalOverflow(page);
});

/** An outlined button on one line: a border, no underline, one line high. */
async function expectSiteButton(button: Locator, red: boolean) {
  await expect(button).toBeVisible();
  const style = await button.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      border: s.borderTopStyle,
      underline: s.textDecorationLine.includes("underline"),
      height: el.getBoundingClientRect().height,
      lineHeight: parseFloat(s.lineHeight) || 20,
      color: s.color,
      borderColor: s.borderTopColor,
    };
  });
  expect(style.border).toBe("solid");
  expect(style.underline).toBe(false);
  // One line of text: the button's minimum height, not two lines' worth.
  expect(style.height).toBeLessThan(40 + style.lineHeight);
  if (red) expect(style.color).toBe(style.borderColor);
}

test("the Status field's actions are buttons like the rest of the site, on the record and in the slide-over", async ({ page }, testInfo) => {
  await signInAsAdmin(page);
  const lead = await fixture(page, { name: `Btns${letters()} ${testInfo.project.name}`, status: "voicemail" });

  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  const note = page.locator('[data-status-action="note"]');
  const dnc = page.locator('[data-status-action="dnc"]');
  await expect(note).toHaveText("Change status with a note");
  await expect(dnc).toHaveText("Mark do not call");
  await expectSiteButton(note, false);
  await expectSiteButton(dnc, true);
  await expectNoHorizontalOverflow(page);
  // Same behaviour: they open the same forms.
  await note.click();
  await expect(page.getByRole("form", { name: "Change status with a note" })).toBeVisible();
  await page.getByRole("form", { name: "Change status with a note" }).getByRole("button", { name: "Cancel" }).click();
  await dnc.click();
  await expect(page.getByRole("group", { name: `Mark ${lead.name} do not call?` })).toBeVisible();
  await page.getByRole("group", { name: `Mark ${lead.name} do not call?` }).getByRole("button", { name: "Cancel" }).click();

  await page.goto(`/organizations?q=${encodeURIComponent(lead.name)}`);
  await page.getByRole("button", { name: lead.name, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: lead.name });
  await expectSiteButton(sheet.locator('[data-status-action="note"]'), false);
  await expectSiteButton(sheet.locator('[data-status-action="dnc"]'), true);
  await expectNoHorizontalOverflow(page);
});
