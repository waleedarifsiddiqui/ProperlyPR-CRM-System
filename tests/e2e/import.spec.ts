import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { parseCsv, toCsv } from "../../src/lib/csv";
import { expectNoHorizontalOverflow, signInAs, signInAsAdmin } from "./helpers/auth";

/**
 * CSV import of organizations and the first Review page (unit 1.4), on a phone
 * and on a desktop (done rule 3), in a real browser.
 *
 * The mock data the e2e server is seeded with already holds the six rows of
 * docs/samples/organizations.csv, so importing that file as it is updates
 * them (same EIN). The main flow imports a copy whose organizations are
 * unique to the test, so it creates new rows that no other test touches.
 */

const SAMPLE_PATH = path.join(process.cwd(), "docs", "samples", "organizations.csv");

/**
 * Letters only. (Until unit 1.8 the list search also matched phone numbers on
 * any three digits in the search text, so a suffix with digits could match
 * unrelated leads; now only a term written like a phone number does.)
 */
function uniqueSuffix(testInfo: TestInfo): string {
  const letters = Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `Csvtest ${testInfo.project.name} ${letters}`;
}

/**
 * The sample file with every organization renamed (and no EIN or domain, so
 * nothing matches the seeded copies), its own phone numbers, and the third
 * row's rep changed to "Sahar", who isn't on the team.
 */
function uniqueCopyOfSample(suffix: string): { csv: string; names: string[] } {
  const [header, ...rows] = parseCsv(readFileSync(SAMPLE_PATH, "utf8"));
  const col = (name: string) => header.indexOf(name);
  const names: string[] = [];
  const out = rows.map((row, i) => {
    const next = [...row];
    next[col("Organization")] = `${row[col("Organization")]} ${suffix}`;
    next[col("EIN")] = "";
    next[col("Domain")] = "";
    next[col("Website")] = "";
    if (row[col("Phone")]) next[col("Phone")] = `862${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
    if (i === 2) next[col("Assigned rep")] = "Sahar";
    names.push(next[col("Organization")]);
    return next;
  });
  return { csv: toCsv(header, out), names };
}

async function waitForLive(page: Page) {
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

function countRow(page: Page, term: string) {
  return page.getByTestId("import-counts").locator("div").filter({ has: page.getByText(term, { exact: true }) }).locator("dd");
}

test.describe("CSV import", () => {
  test("an admin previews and imports a file; the table, the batch filter, Review and another open board follow", async ({
    page,
    browser,
  }, testInfo) => {
    const suffix = uniqueSuffix(testInfo);
    const { csv, names } = uniqueCopyOfSample(suffix);
    await signInAsAdmin(page);

    // Someone else has the board open, filtered to this test's organizations (empty for now).
    const other = await browser.newContext();
    try {
      const board = await other.newPage();
      await signInAsAdmin(board);
      await board.goto(`/organizations?view=board&q=${encodeURIComponent(suffix)}`);
      await waitForLive(board);
      await expect(board.locator("[data-lead-card]")).toHaveCount(0);
      await board.evaluate(() => {
        (window as unknown as { __noReload?: boolean }).__noReload = true;
      });

      // Step 1: choose a file.
      await page.goto("/organizations");
      await page.getByRole("link", { name: "Import CSV" }).click();
      await expect(page).toHaveURL(/\/organizations\/import$/);
      await expect(page.getByRole("heading", { level: 1, name: "Import organizations" })).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await expect(page.getByLabel("CSV file", { exact: true })).toBeEnabled();

      // Step 2: the preview.
      await page.getByLabel("CSV file", { exact: true }).setInputFiles({ name: "organizations.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await expect(page.getByRole("heading", { name: "Preview of organizations.csv" })).toBeVisible();
      await expect(countRow(page, "Rows in the file")).toHaveText("6");
      await expect(countRow(page, "Will import cleanly")).toHaveText("4");
      await expect(countRow(page, "Will import with review items")).toHaveText("2");
      await expect(countRow(page, "Invalid and skipped")).toHaveText("0");
      const why = page.getByRole("region", { name: "Why rows need review or are skipped" });
      await expect(why.getByRole("listitem").filter({ hasText: 'Rep "Sahar" not matched' })).toContainText("×1");
      await expect(why.getByRole("listitem").filter({ hasText: "No phone number" })).toContainText("×1");
      await expect(page.getByText("24 of 24 columns found.")).toBeVisible();
      // The rows as they'll be stored: New, the file's status kept for reference.
      const firstRow = page.locator('[data-preview-line="2"]');
      await expect(firstRow).toContainText(names[0]);
      await expect(firstRow).toContainText("(file: Contact review)");
      await expect(page.locator('[data-preview-line="4"]')).toContainText('Unassigned (no match for "Sahar")');
      await expectNoHorizontalOverflow(page);

      // Step 3: import.
      await page.getByRole("button", { name: "Import 6 organizations" }).click();
      await expect(page.getByRole("heading", { name: "Import finished" })).toBeVisible();
      await expect(page.getByRole("status").filter({ hasText: "added 6 new organizations" })).toContainText("2 items to review.");
      await expectNoHorizontalOverflow(page);

      // The other person's board gains the six new cards without a reload.
      await expect(board.locator("[data-lead-card]")).toHaveCount(6);
      for (const name of names) await expect(board.locator("[data-lead-card]").filter({ hasText: name })).toHaveCount(1);
      expect(await board.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload === true)).toBe(true);

      // "View imported": the table filtered to this batch, with its chip.
      await page.getByRole("link", { name: "View imported" }).click();
      await expect(page).toHaveURL(/\/organizations\?batch=[0-9a-f-]{36}$/);
      await expect(page.getByRole("button", { name: /^Imported .+ ET$/ })).toBeVisible();
      await expect(page.getByText(/^6 leads/)).toBeVisible();
      for (const name of names) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "101 INC", exact: true })).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // Review lists the two items, and one can be resolved.
      await page.goto("/review");
      await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
      const unmatched = page.locator('[data-review-group="rep_not_matched"]');
      await expect(unmatched.getByRole("listitem").filter({ hasText: names[2] })).toContainText('The file named "Sahar"');
      const noPhone = page.locator('[data-review-group="missing_phone"]');
      await expect(noPhone.getByRole("listitem").filter({ hasText: names[1] })).toContainText("The file had no phone number.");
      await expectNoHorizontalOverflow(page);
      await unmatched.getByRole("button", { name: `Mark resolved: ${names[2]}` }).click();
      await expect(unmatched.getByRole("listitem").filter({ hasText: names[2] })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
      await expect(page.getByText(names[2])).toHaveCount(0);
      await expect(page.locator('[data-review-group="missing_phone"]').getByText(names[1])).toBeVisible();
    } finally {
      await other.close();
    }
  });

  test("the sample file as it is: all six are already in the CRM, so only empty fields would be filled in", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto("/organizations/import");
    // The file input is enabled once the page is interactive.
    await expect(page.getByLabel("CSV file", { exact: true })).toBeEnabled();
    await page.getByLabel("CSV file", { exact: true }).setInputFiles(SAMPLE_PATH);
    await expect(page.getByRole("heading", { name: "Preview of organizations.csv" })).toBeVisible();
    await expect(countRow(page, "Rows in the file")).toHaveText("6");
    await expect(countRow(page, "Already in the CRM: only empty fields are filled in")).toContainText("6");
    await expect(countRow(page, "Invalid and skipped")).toHaveText("0");
    await expect(page.getByText("24 of 24 columns found.")).toBeVisible();
    await expect(page.locator('[data-preview-line="2"]')).toContainText("Already in the CRM");
    await page.getByRole("button", { name: "Import 6 organizations" }).click();
    await expect(page.getByRole("status").filter({ hasText: "matched 6 organizations already in the CRM" })).toBeVisible();
    await expect(page.getByRole("link", { name: "View imported" })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });

  test("a file without an Organization column, and one over 10 MB, are refused with a clear message", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto("/organizations/import");
    await expect(page.getByLabel("CSV file", { exact: true })).toBeEnabled();
    await page
      .getByLabel("CSV file", { exact: true })
      .setInputFiles({ name: "people.csv", mimeType: "text/csv", buffer: Buffer.from('"Name","Phone"\r\n"Ann","6095550100"\r\n') });
    await expect(page.getByRole("alert").filter({ hasText: 'The file has no "Organization" column' })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Import / })).toBeDisabled();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("button", { name: "Choose another file" }).click();
    await expect(page.getByLabel("CSV file", { exact: true })).toBeEnabled();
    await page
      .getByLabel("CSV file", { exact: true })
      .setInputFiles({ name: "huge.csv", mimeType: "text/csv", buffer: Buffer.alloc(10 * 1024 * 1024 + 1, "a") });
    await expect(page.getByRole("alert").filter({ hasText: "huge.csv is larger than 10 MB" })).toBeVisible();

    // The server refuses it too, without reading past the limit.
    const response = await page.request.post("/api/imports?step=preview&name=huge.csv", {
      headers: { "Content-Type": "text/csv" },
      data: Buffer.alloc(10 * 1024 * 1024 + 1, "a"),
    });
    expect(response.status()).toBe(413);
    expect((await response.json()).error).toMatch(/larger than 10 MB/);
  });

  test("a rep imports a file (unit 1.6): rows for other reps leave her lists, another rep's organization is only marked do not call", async ({
    page,
    browser,
  }, testInfo) => {
    const suffix = uniqueSuffix(testInfo);
    const randomPhone = () => `862${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
    const ein = String(Math.floor(Math.random() * 900_000_000) + 100_000_000);

    // Eman's organization, already in the CRM.
    await signInAsAdmin(page);
    const fixture = await page.request.post("/api/test/fixtures", {
      data: { name: `Emans own ${suffix}`, repEmail: "eman@properlypr.com", ein },
    });
    expect(fixture.ok()).toBe(true);
    const theirs = (await fixture.json()) as { leadId: string; name: string };

    const mine = `Repfile mine ${suffix}`;
    const open = `Repfile open ${suffix}`;
    const forEman = `Repfile eman ${suffix}`;
    const columns = ["Organization", "EIN", "Phone", "Assigned rep", "Status", "Mailing address"];
    const csv = toCsv(columns, [
      [mine, "", randomPhone(), "Sehar", "Cold calls", ""],
      [open, "", randomPhone(), "", "", ""],
      [forEman, "", randomPhone(), "Eman", "", ""],
      [`Renamed in the file ${suffix}`, ein, randomPhone(), "Sehar", "Do not call", "1 Somewhere St"],
    ]);

    const rep = await browser.newContext();
    try {
      const repPage = await rep.newPage();
      await signInAs(repPage, "sehar@properlypr.com");
      await expect(repPage).toHaveURL(/\/today$/);

      // Step 1: the Import CSV link is there for reps too.
      await repPage.goto("/organizations");
      await repPage.getByRole("link", { name: "Import CSV" }).click();
      await expect(repPage).toHaveURL(/\/organizations\/import$/);
      await expect(repPage.getByRole("heading", { level: 1, name: "Import organizations" })).toBeVisible();
      await expect(repPage.getByTestId("rep-import-note")).toContainText("leave your lists");
      await expect(repPage.getByLabel("CSV file", { exact: true })).toBeEnabled();
      await expectNoHorizontalOverflow(repPage);

      // Step 2: the preview says what happens to other reps' rows.
      await repPage
        .getByLabel("CSV file", { exact: true })
        .setInputFiles({ name: "my-leads.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await expect(repPage.getByRole("heading", { name: "Preview of my-leads.csv" })).toBeVisible();
      await expect(countRow(repPage, "Rows in the file")).toHaveText("4");
      await expect(countRow(repPage, "Will be assigned to other reps: they leave your lists")).toHaveText("1");
      await expect(countRow(repPage, "Another rep's organization: left as it is")).toContainText("1 will be marked do not call");
      const theirsCard = repPage.locator('[data-preview-line="5"]');
      await expect(theirsCard).toContainText("Belongs to another rep, so it is left as it is.");
      await expect(theirsCard).toContainText("still marked do not call");
      // The other rep's organization isn't named.
      await expect(repPage.getByText(theirs.name)).toHaveCount(0);
      await expectNoHorizontalOverflow(repPage);

      // Step 3: import.
      await repPage.getByRole("button", { name: "Import 3 organizations" }).click();
      await expect(repPage.getByRole("heading", { name: "Import finished" })).toBeVisible();
      await expect(repPage.getByRole("status").filter({ hasText: "added 3 new organizations" })).toBeVisible();
      const notes = repPage.getByTestId("import-rep-notes");
      await expect(notes).toContainText("1 organization was assigned to other reps, so it isn't on your lists.");
      await expect(notes).toContainText("1 organization already belongs to another rep and was left as it was.");
      await expectNoHorizontalOverflow(repPage);

      // Her batch: her own and the unassigned one; Eman's row isn't on her list.
      await repPage.getByRole("link", { name: "View imported" }).click();
      await expect(repPage).toHaveURL(/\/organizations\?batch=[0-9a-f-]{36}$/);
      await expect(repPage.getByRole("button", { name: /^Imported .+ ET$/ })).toBeVisible();
      await expect(repPage.getByRole("button", { name: mine, exact: true })).toBeVisible();
      await expect(repPage.getByRole("button", { name: open, exact: true })).toBeVisible();
      await expect(repPage.getByRole("button", { name: forEman, exact: true })).toHaveCount(0);
      await expectNoHorizontalOverflow(repPage);
    } finally {
      await rep.close();
    }

    // As an admin: Eman's lead got the do-not-call flag and kept its rep and name.
    const detail = await (await page.request.get(`/api/leads/${theirs.leadId}`)).json();
    // (The test sign-in renames a rep after their address, so match either spelling.)
    expect(detail).toMatchObject({ doNotCall: true, assignedRepName: expect.stringMatching(/^eman$/i), organizationName: theirs.name });
    // The row for Eman went to her.
    await page.goto(`/organizations?q=${encodeURIComponent(forEman)}`);
    await expect(page.locator("[data-lead-row]").filter({ hasText: forEman })).toContainText(/eman/i);
  });
});
