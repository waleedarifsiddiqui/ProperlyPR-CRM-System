import { expect, test } from "@playwright/test";
import { resetClock } from "../helpers/clock";
import { fixture, person, sessionFor } from "./helpers";

/**
 * Phase 8, section 1, reproduction (kept as the record of the defect; the
 * checks 1A-1D are in today.spec.ts): rep A has one unfinished manual task due
 * Dec 31, 12:00 AM ET and no overdue sales obligation. At 11:50 AM ET on Jan 1,
 * Today → Mine must not say "nothing overdue".
 */

const NOW = "2027-01-01T16:50:00.000Z"; // Jan 1, 2027, 11:50 AM ET
const DEC_31_MIDNIGHT_ET = "2026-12-31T05:00:00.000Z";

test.afterEach(async ({ request }) => {
  await request.post("/api/test/clock", { data: { now: null } });
});

test("reproduction: Today → Mine with one overdue manual task", async ({ browser, request }) => {
  const rep = await person(request, "repro.rep.a@properlypr.com", "Riley Repro", "rep", { callsPerDayGoal: 40 });
  const lead = await fixture(request, {
    name: "Repro Harbor Arts Council",
    status: "interested",
    dueToday: false,
    repEmail: rep.email,
    tasks: [{ type: "custom", title: "Send the signed board letter", dueAt: DEC_31_MIDNIGHT_ET, ownerEmail: rep.email }],
  });
  const { context, page } = await sessionFor(browser, rep.email, { at: NOW });
  const header = page.locator("[data-tour='today-header']");
  await expect(header).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("repro-today.png"), fullPage: true });
  await expect(header, "the header must not claim nothing is overdue").not.toContainText("nothing overdue", { ignoreCase: true });
  await expect(header).toContainText("1 overdue task");
  // Leave no overdue task behind: today.spec.ts counts the whole team's work in the same database.
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && Boolean(r.request().headers()["next-action"]));
  await page.locator(`[data-task-id='${lead.taskIds[0]}']`).getByRole("button", { name: "Complete" }).click();
  await (await answered).finished();
  await resetClock(page);
  await context.close();
});
