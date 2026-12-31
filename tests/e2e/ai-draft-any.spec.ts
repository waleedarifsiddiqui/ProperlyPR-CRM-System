import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { expectNoHorizontalOverflow, signInAs } from "./helpers/auth";
import { COMPANY_PHONE } from "./helpers/company-phone";
import { fakeGoogleState, SHARED_EMAIL } from "./helpers/shared-mailbox";

/**
 * Unit 5.2, "Draft with AI" for any email (done rules
 * docs/done/inbox-templates.md 5, 7 and 8; follow-up.md 9b), on a phone and
 * on a desktop, nothing scrolling sideways, against the fake Claude API
 * (/api/test/anthropic, through the real SDK; the e2e server has a stand-in
 * key).
 *
 * - From the record: the rep has written a few words, types what the email is
 *   for and presses Draft; the subject and message are replaced by the draft,
 *   with a note saying what it was drafted from; Undo puts the rep's words
 *   back; Draft again (Enter in the instruction) drafts it again; nothing is
 *   sent until the rep presses Send, and then it goes from the shared mailbox
 *   exactly as shown. What went to Claude: the lead's history (the earlier
 *   email), the instruction in its tag, signed ProperlyPR with the company
 *   phone, and never the lead's address or the rep.
 * - From the dock, a lead picked in To, no instruction: the natural next email.
 * - Refused on the server, before anything goes to Claude: a do-not-call lead,
 *   a do-not-email lead (whose record has no Email button), another rep's
 *   lead, a request from another site, someone signed out, an instruction too
 *   long.
 */

type Fixture = { leadId: string; organizationId: string; name: string };
type FakeClaudeRequest = { apiKeyOk: boolean; fields: string[]; body: Record<string, unknown> };

function letters(count = 8): string {
  return Array.from({ length: count }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

async function newRep(page: Page, testInfo: TestInfo, label: string): Promise<string> {
  const email = `ada.${label}.${testInfo.project.name[0]}${letters(5)}@properlypr.com`.toLowerCase();
  expect((await page.request.post("/api/test/users", { data: { email, role: "rep", status: "approved" } })).ok()).toBe(true);
  return email;
}

async function fixture(page: Page, body: Record<string, unknown>): Promise<Fixture> {
  // No phone: the fixtures' default number is shared with other tests' do-not-call leads.
  const response = await page.request.post("/api/test/fixtures", { data: { phone: null, status: "interested", ...body } });
  expect(response.ok(), `fixture ${String(body.name)}`).toBe(true);
  return (await response.json()) as Fixture;
}

async function answer(request: APIRequestContext, match: string, subject: string, body: string) {
  expect((await request.post("/api/test/anthropic/test/answer", { data: { match, subject, body } })).ok()).toBe(true);
}

async function claudeRequests(request: APIRequestContext): Promise<FakeClaudeRequest[]> {
  const response = await request.get("/api/test/anthropic/test/state");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { requests: FakeClaudeRequest[] }).requests;
}

function promptOf(r: FakeClaudeRequest): string {
  return ((r.body.messages ?? []) as { content: string }[]).map((m) => m.content).join("\n");
}

function composer(page: Page): Locator {
  return page.locator('[data-email-composer="open"]');
}

function toasts(page: Page) {
  return page.getByRole("region", { name: "Notifications" });
}

/** Clicks a compose-panel button near its left edge (next dev's badge sits in the bottom-right corner on a phone). */
async function tap(button: Locator) {
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  await button.click({ position: { x: 8, y: box ? box.height / 2 : 10 } });
}

async function openRecord(page: Page, lead: Fixture) {
  await page.goto(`/organizations/${lead.organizationId}`);
  await expect(page.getByRole("heading", { level: 1, name: lead.name })).toBeVisible();
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
}

async function openCompose(page: Page) {
  await expect(async () => {
    await page.locator("[data-email-compose]").first().click({ timeout: 2_000 });
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test("Draft with AI on the record: the rep says what the email is for, checks the draft, can undo it, and sends it", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const tag = `Ada${letters()}`;
  const rep = await newRep(page, testInfo, "rec");
  const address = `ada.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const lead = await fixture(page, { name: `${tag} Harbor Arts ${testInfo.project.name}`, repEmail: rep, email: address });
  const ask = `Pricing${letters(6)}`;
  const draftSubject = `Our ${ask} options for ${lead.name}`;
  const draftBody = `Hi Test,\n\nAs promised, here are our ${ask} options.\n\nBest,\nProperlyPR\n${COMPANY_PHONE}`;
  const againSubject = `A shorter note on ${ask}`;
  const againBody = `Hi Test,\n\nA shorter version about ${ask}.\n\nBest,\nProperlyPR\n${COMPANY_PHONE}`;
  await answer(page.request, ask, draftSubject, draftBody);
  await answer(page.request, ask, againSubject, againBody);

  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);
  await openRecord(page, lead);

  // An earlier email, so the lead has history to draft from.
  const earlier = `First note ${tag}`;
  await openCompose(page);
  await expect(composer(page).locator("[data-email-send]")).toBeEnabled();
  await composer(page).getByLabel("Subject").fill(earlier);
  await composer(page).getByLabel("Message").fill("Hi,\n\nA first note about press for your spring gala.");
  await tap(composer(page).getByRole("button", { name: "Send", exact: true }));
  await expect(toasts(page)).toContainText(`Email sent to ${address} from ${SHARED_EMAIL}.`);
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);

  // A new email: the rep starts writing, then asks for a draft.
  await openCompose(page);
  const compose = composer(page);
  const subject = compose.getByLabel("Subject");
  const message = compose.getByLabel("Message");
  await expect(compose.locator("[data-email-send]")).toBeEnabled();
  await subject.fill("My subject");
  await message.fill("My own words");
  const strip = compose.locator("[data-email-ai]");
  await expect(strip).toHaveAttribute("data-email-ai", "idle");
  await expectNoHorizontalOverflow(page);
  const before = (await claudeRequests(page.request)).length;
  await compose.getByRole("button", { name: "Draft with AI" }).click();
  await expect(strip).toHaveAttribute("data-email-ai", "open");
  const instruction = compose.getByLabel(/What's this email for\?/);
  await expect(instruction).toBeFocused();
  await expect(strip).toContainText("Nothing is sent until you press Send.");
  await expectNoHorizontalOverflow(page);
  await instruction.fill(`send our ${ask} and two examples`);
  await compose.getByRole("button", { name: "Draft", exact: true }).click();

  // The draft replaces the subject and message, with where it came from.
  await expect(strip).toHaveAttribute("data-email-ai", "ready");
  await expect(subject).toHaveValue(draftSubject);
  await expect(message).toHaveValue(draftBody);
  const note = compose.locator("[data-email-ai-note]");
  await expect(note).toContainText("AI draft");
  await expect(note).toContainText(/Drafted from what you asked for and 1 email sent(,| and)/);
  await expect(note).toContainText("check every word before sending");
  await expectNoHorizontalOverflow(page);

  // What went to Claude: the history, the instruction as data, the ProperlyPR signature; not the address, not the rep.
  const sent = (await claudeRequests(page.request)).slice(before).filter((r) => promptOf(r).includes(ask));
  expect(sent).toHaveLength(1);
  const prompt = promptOf(sent[0]);
  expect(sent[0].apiKeyOk).toBe(true);
  expect(sent[0].body.model).toBe("claude-opus-5-5");
  expect(sent[0].fields).toContain("output_config");
  expect(prompt).toContain(`<instruction>send our ${ask} and two examples</instruction>`);
  expect(prompt).toContain(earlier);
  expect(prompt).toContain(`<company>ProperlyPR</company>\n<phone>${COMPANY_PHONE}</phone>`);
  expect(prompt).not.toContain(address);
  expect(prompt).not.toContain(rep);
  expect(prompt).not.toContain(rep.split("@")[0]);
  expect(String(sent[0].body.system)).toContain("<instruction>");

  // Nothing was sent: only the earlier email.
  expect((await fakeGoogleState(page.request)).sent.filter((m) => m.to.includes(address))).toHaveLength(1);

  // Undo puts the rep's own words back.
  await compose.getByRole("button", { name: "Undo" }).click();
  await expect(subject).toHaveValue("My subject");
  await expect(message).toHaveValue("My own words");

  // Draft again, with Enter in the instruction.
  await compose.getByRole("button", { name: /^Draft (with AI|again)$/ }).click();
  await expect(instruction).toHaveValue(`send our ${ask} and two examples`);
  await instruction.press("Enter");
  await expect(subject).toHaveValue(againSubject);
  await expect(message).toHaveValue(againBody);
  await expect(compose.getByRole("button", { name: "Draft again" })).toBeVisible();

  // The rep edits and sends: through the shared mailbox, exactly as shown.
  const edited = `${againBody}\n\nP.S. Edited ${tag}.`;
  await message.fill(edited);
  await tap(compose.getByRole("button", { name: "Send", exact: true }));
  // (The first email's toast may still be showing, so wait for the panel to close and the mailbox to have it.)
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  await expect.poll(async () => (await fakeGoogleState(page.request)).sent.filter((m) => m.to.includes(address)).length).toBe(2);
  const mail = (await fakeGoogleState(page.request)).sent.filter((m) => m.to.includes(address));
  const last = mail.find((m) => m.subject === againSubject);
  expect(last, "the drafted email").toBeTruthy();
  expect(last!.account).toBe(SHARED_EMAIL);
  expect(last!.body).toContain(`P.S. Edited ${tag}.`);
  expect(last!.body).toContain(`ProperlyPR\n${COMPANY_PHONE}`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(againSubject);
  await expectNoHorizontalOverflow(page);
});

test("Draft with AI from the dock: a lead picked in To, no instruction, the natural next email", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const tag = `Adk${letters()}`;
  const rep = await newRep(page, testInfo, "dock");
  const address = `adk.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  // A new lead: no calls, emails, replies or outcomes on record.
  const lead = await fixture(page, { name: `${tag} Lantern Hall ${testInfo.project.name}`, repEmail: rep, email: address, status: "new" });
  const draftSubject = `Hello from ProperlyPR, ${tag}`;
  const draftBody = `Hi Test,\n\nWe help organizations like yours get press.\n\nBest,\nProperlyPR\n${COMPANY_PHONE}`;
  await answer(page.request, tag, draftSubject, draftBody);

  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.locator('[data-live-state="live"]').first()).toBeAttached();
  await expect(async () => {
    await tap(page.locator("[data-email-pill]"));
    await expect(composer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  // No lead yet: nothing to draft from.
  await expect(composer(page).locator("[data-email-ai]")).toHaveCount(0);
  await composer(page).getByRole("combobox", { name: /^To:/ }).fill(`${tag} Lantern`);
  await page.getByRole("option", { name: new RegExp(lead.name) }).click();
  await expect(composer(page)).toHaveAttribute("data-email-dock", "lead");

  const compose = composer(page);
  await compose.getByRole("button", { name: "Draft with AI" }).click();
  await compose.getByRole("button", { name: "Draft", exact: true }).click();
  await expect(compose.getByLabel("Subject")).toHaveValue(draftSubject);
  await expect(compose.getByLabel("Message")).toHaveValue(draftBody);
  await expect(compose.locator("[data-email-ai-note]")).toContainText("This lead has no calls, emails, replies or call outcomes on record");
  await expectNoHorizontalOverflow(page);

  const sent = (await claudeRequests(page.request)).filter((r) => promptOf(r).includes(tag));
  expect(sent).toHaveLength(1);
  expect(promptOf(sent[0])).toContain("<instruction>none: write the natural next email</instruction>");
  expect(promptOf(sent[0])).toContain("(nothing on record yet)");
  expect(promptOf(sent[0])).not.toContain(address);

  // Discarded: nothing sent.
  await compose.getByRole("button", { name: /^Close the / }).click();
  const confirm = compose.getByRole("group", { name: /^Discard this / });
  if (await confirm.isVisible()) await confirm.getByRole("button", { name: "Discard" }).click();
  await expect(page.locator("[data-email-composer]")).toHaveCount(0);
  expect((await fakeGoogleState(page.request)).sent.filter((m) => m.to.includes(address))).toHaveLength(0);
});

test("the server refuses a draft before anything goes to Claude: do not call, do not email, another rep's lead, another site, signed out", async ({
  page,
  playwright,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const tag = `Adr${letters()}`;
  const rep = await newRep(page, testInfo, "ref");
  const other = await newRep(page, testInfo, "oth");
  const mail = (label: string) => `adr.${label}.${tag}.${testInfo.project.name}@example.org`.toLowerCase();
  const dnc = await fixture(page, { name: `${tag} Quiet ${testInfo.project.name}`, repEmail: rep, email: mail("dnc"), status: "do_not_call" });
  const dne = await fixture(page, { name: `${tag} Unsubscribed ${testInfo.project.name}`, repEmail: rep, email: mail("dne"), doNotEmail: true });
  const theirs = await fixture(page, { name: `${tag} Theirs ${testInfo.project.name}`, repEmail: other, email: mail("theirs") });
  const mine = await fixture(page, { name: `${tag} Mine ${testInfo.project.name}`, repEmail: rep, email: mail("mine") });

  await signInAs(page, rep);
  await expect(page).toHaveURL(/\/today$/);
  const before = (await claudeRequests(page.request)).length;
  const draft = (id: string, data: unknown = {}, headers: Record<string, string> = {}) =>
    page.request.post(`/api/leads/${id}/email-draft`, { data: data as Record<string, unknown>, headers });

  const refusedDnc = await draft(dnc.leadId);
  expect(refusedDnc.status()).toBe(403);
  expect(((await refusedDnc.json()) as { error: string }).error).toContain("do-not-call");
  const refusedDne = await draft(dne.leadId);
  expect(refusedDne.status()).toBe(403);
  expect((await draft(theirs.leadId)).status()).toBe(404);
  expect((await draft(mine.leadId, {}, { origin: "https://elsewhere.example" })).status()).toBe(403);
  const tooLong = await draft(mine.leadId, { instruction: "x".repeat(301) });
  expect(tooLong.status()).toBe(400);
  expect((await draft(mine.leadId, { instruction: "x".repeat(5_000) })).status()).toBe(413);
  const anonymous = await playwright.request.newContext({ baseURL });
  try {
    expect((await anonymous.post(`/api/leads/${mine.leadId}/email-draft`, { data: {} })).status()).toBe(401);
  } finally {
    await anonymous.dispose();
  }
  // None of these leads (all named with this test's tag) reached Claude.
  expect((await claudeRequests(page.request)).slice(before).filter((r) => promptOf(r).includes(tag))).toHaveLength(0);

  // The do-not-email lead's record has no Email button at all, so no Draft with AI.
  await openRecord(page, dne);
  await expect(page.locator("[data-email-compose]")).toHaveCount(0);
  await expect(page.locator("[data-email-ai]")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
