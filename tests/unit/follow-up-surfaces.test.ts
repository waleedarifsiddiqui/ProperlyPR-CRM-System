import { readFileSync } from "node:fs";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { emailTemplates, leadStatusHistory, leads, organizations, tasks, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  DEFAULT_FOLLOW_UP_TEMPLATES,
  fillTemplate,
  firstName,
  FOLLOW_UP_TEMPLATE_KEYS,
  formatAgreedForEmail,
  parseRepPhone,
  parseTemplateInput,
  templateValues,
  unfilledMessage,
  unfilledPlaceholders,
} from "@/lib/email-templates";
import { stepTemplateKey, TRACK_LABELS, trackStep } from "@/lib/follow-up";
import { NO_FOLLOW_UP_TEXT } from "@/lib/follow-up-view";
import type { LeadStatus } from "@/lib/status-values";
import { saveFollowUpTemplateAction, saveMyPhoneAction } from "@/app/actions/email-templates";
import { getEmailComposeInfo, sendLeadEmail } from "@/server/email";
import { saveCompanyPhone } from "@/server/company-settings";
import { getMyDetails, listFollowUpTemplates, resetFollowUpTemplate, saveFollowUpTemplate, saveMyPhone } from "@/server/email-templates";
import { DoNotCallError, DoNotEmailError, ForbiddenError, InvalidInputError, NotFoundError } from "@/server/errors";
import { loadLeadFollowUp } from "@/server/follow-up-view";
import { setGoogleClientForTests } from "@/server/google-api";
import { changeLeadStatus } from "@/server/leads";
import { STEP_ALREADY_SENT, STEP_GONE, STEP_NO_EMAIL } from "@/server/step-email";
import { getTodayTasks, loadNotificationSummary } from "@/server/task-summary";
import { completeTask, listLeadTasks } from "@/server/tasks";
import { createFakeGoogle, type FakeGoogle } from "../helpers/fake-google";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";
import { connectSharedMailbox, sharedSenderUser } from "../helpers/shared-mailbox";

/**
 * Unit 3.7a-2, the follow-up system's surfaces (docs/done/follow-up.md rules
 * 5 and 7, on the 3.7a-1 engine):
 *
 * - rule 7: email steps carry a template key; templates live in
 *   `email_templates` keyed by step key, with defaults shipped in migration
 *   0029; admins edit them (reps can't); the compose panel opened from a step
 *   is filled from the step's template; sending from the step marks it done
 *   (unless unticked) and the engine sets the next step; nothing is sent
 *   unless the rep sends it; a placeholder the CRM couldn't fill blocks Send;
 *   do-not-email and the other email guards still refuse on the server.
 * - rule 5: the lead's follow-up as the record and slide-over show it (none,
 *   running, ended), and the step rows on Today and in the bell, named by
 *   track and step.
 *
 * The real server functions against a seeded in-memory database and an
 * in-memory Google (nothing reaches Google).
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", async () => {
  const { ForbiddenError: Forbidden } = await import("@/server/errors");
  return {
    requireUser: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      return session.user;
    }),
    requireAdmin: vi.fn(async () => {
      if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
      if (session.user.role !== "admin") throw new Forbidden();
      return session.user;
    }),
  };
});
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let admin: User;
let sehar: User;
let eman: User;
let google: FakeGoogle;
let n = 0;

async function makeLead(values: { repId?: string | null; personName?: string | null; email?: string | null; status?: LeadStatus } = {}) {
  n++;
  const [org] = await db()
    .insert(organizations)
    .values({ name: `Surfaces Org ${n}`, assignedRepId: values.repId ?? null })
    .returning();
  const [lead] = await db()
    .insert(leads)
    .values({
      organizationId: org.id,
      personName: values.personName === undefined ? "Maria López" : values.personName,
      workingEmail: values.email === undefined ? `maria${n}@example.org` : values.email,
      emailAllowed: "yes",
      phone: `212555${String(1000 + n).padStart(4, "0")}`,
      status: values.status ?? "new",
      assignedRepId: values.repId ?? null,
    })
    .returning();
  return { org, lead };
}

async function openSteps(leadId: string) {
  return (await db().select().from(tasks).where(eq(tasks.leadId, leadId)).orderBy(asc(tasks.createdAt))).filter(
    (t) => t.status === "open" && t.trackId !== null,
  );
}

async function taskRow(id: string) {
  const [row] = await db().select().from(tasks).where(eq(tasks.id, id));
  return row;
}

/** A lead of Sehar's on the Email requested track; its open step is the first email. */
async function emailRequestedLead(values: Parameters<typeof makeLead>[0] = {}) {
  const made = await makeLead({ repId: sehar.id, ...values });
  session.user = sehar;
  await changeLeadStatus(made.lead.id, "email_requested", "Wants the pricing deck");
  const [step] = await openSteps(made.lead.id);
  expect(step.title).toBe("Email requested: Send the email within 15 min");
  return { ...made, step };
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  admin = await userByEmail(db(), "waleed@properlypr.com");
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
  const hunza = await sharedSenderUser(db(), "admin");
  google = createFakeGoogle();
  setGoogleClientForTests(() => google);
  expect((await connectSharedMailbox(db(), google, hunza)).result).toBe("connected");
});

afterAll(() => {
  setGoogleClientForTests(null);
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  session.user = sehar;
  await db().update(users).set({ phone: null }).where(eq(users.id, sehar.id));
});

// --- Templates, pure -------------------------------------------------------------------

describe("templates and placeholders (rule 7)", () => {
  it("each email step names its template; call steps have none", () => {
    expect(trackStep("email", null, 0)?.templateKey).toBe("follow_up.email_requested.first");
    expect(trackStep("email", null, 1)?.templateKey).toBeNull();
    expect(trackStep("email", null, 2)?.templateKey).toBe("follow_up.email_requested.again");
    expect(trackStep("email", null, 3)?.templateKey).toBeNull();
    expect(trackStep("nurture", null, 0)?.templateKey).toBe("follow_up.nurture.30");
    expect(trackStep("nurture", null, 1)?.templateKey).toBe("follow_up.nurture.60");
    expect(trackStep("nurture", null, 4)?.templateKey).toBe("follow_up.nurture.90");
    expect(trackStep("nurture", "after_not_interested", 0)?.templateKey).toBe("follow_up.nurture.90");
    for (const kind of ["no_answer", "callback"] as const) {
      for (let i = 0; i < 3; i++) expect(trackStep(kind, null, i)?.templateKey ?? null).toBeNull();
    }
    expect(stepTemplateKey("email", null, 0, "call")).toBeNull();
    expect(TRACK_LABELS.callback).toBe("Callback requested");
  });

  it("fills what the CRM knows and leaves the rest in the text, listed", () => {
    const values = templateValues({
      personName: "  Maria  López ",
      organizationName: "Hillside Elementary",
      companyPhone: null,
      agreedTime: null,
      zone: null,
    });
    const filled = fillTemplate({ subject: "For {organization}", body: "Hi {first_name},\nCall {company_phone}\n{agreed_time} {unknown} {rep_name}" }, values);
    expect(filled.subject).toBe("For Hillside Elementary");
    // A retired placeholder ({rep_name}) is no longer known: left as typed, like any unknown one (Settings refuses it).
    expect(filled.body).toBe("Hi Maria,\nCall {company_phone}\n{agreed_time} {unknown} {rep_name}");
    expect(filled.missing).toEqual(["company_phone", "agreed_time"]);
    expect(unfilledPlaceholders(filled.subject, filled.body)).toEqual(["company_phone", "agreed_time"]);
    expect(unfilledMessage(["company_phone"])).toBe("Replace {company_phone} before sending: the CRM had nothing to fill it with.");
    expect(unfilledMessage([])).toBeNull();
    expect(firstName("   ")).toBeNull();
  });

  it("signs every email ProperlyPR with the company phone; with none set, the phone line goes and nothing is left to replace (rule 9b)", () => {
    const body = "Hi {first_name},\n\nThanks.\n\nBest,\nProperlyPR\n{company_phone}";
    const lead = { personName: "Maria López", organizationName: "Acme", agreedTime: null, zone: null };
    const withPhone = fillTemplate({ subject: "Hi", body }, templateValues({ ...lead, companyPhone: "2125550199" }));
    expect(withPhone.body).toBe("Hi Maria,\n\nThanks.\n\nBest,\nProperlyPR\n(212) 555-0199");
    expect(withPhone.missing).toEqual([]);
    const without = fillTemplate({ subject: "Hi", body }, templateValues({ ...lead, companyPhone: null }));
    expect(without.body).toBe("Hi Maria,\n\nThanks.\n\nBest,\nProperlyPR");
    expect(without.missing).toEqual([]);
    expect(unfilledPlaceholders(without.subject, without.body)).toEqual([]);
    // Every shipped template: no rep, signed ProperlyPR with the phone on its own line, which goes cleanly while unset.
    for (const key of FOLLOW_UP_TEMPLATE_KEYS) {
      const text = DEFAULT_FOLLOW_UP_TEMPLATES[key];
      expect(`${text.subject}\n${text.body}`, key).not.toMatch(/rep_name|rep_phone|\bI\b|\bme\b|\bmy\b/);
      expect(text.body.endsWith("\nProperlyPR\n{company_phone}"), key).toBe(true);
      const unset = fillTemplate(text, templateValues({ ...lead, companyPhone: null }));
      expect(unset.body.endsWith("\nProperlyPR"), key).toBe(true);
      expect(unset.missing.filter((name) => name === "company_phone"), key).toEqual([]);
      const set = fillTemplate(text, templateValues({ ...lead, companyPhone: "2125550199" }));
      expect(set.body.endsWith("\nProperlyPR\n(212) 555-0199"), key).toBe(true);
    }
  });

  it("says the agreed time in the lead's zone, Eastern when unknown", () => {
    const at = new Date("2027-01-05T19:30:00Z");
    expect(formatAgreedForEmail(at, { zone: "America/Chicago", label: "CT" })).toBe("Tuesday, January 5 at 1:30 PM CT");
    expect(formatAgreedForEmail(at, null)).toBe("Tuesday, January 5 at 2:30 PM ET");
  });

  it("reads Settings' editor: one-line subject, a message, known placeholders only", () => {
    expect(parseTemplateInput({ subject: " Hi\n{organization} ", body: "Hello {first_name}\r\n" })).toEqual({
      ok: true,
      template: { subject: "Hi {organization}", body: "Hello {first_name}" },
    });
    expect(parseTemplateInput({ subject: "", body: "x" })).toMatchObject({ ok: false, field: "subject" });
    expect(parseTemplateInput({ subject: "x".repeat(201), body: "x" })).toMatchObject({ ok: false, field: "subject" });
    expect(parseTemplateInput({ subject: "Hi", body: "  \n " })).toMatchObject({ ok: false, field: "body" });
    expect(parseTemplateInput({ subject: "Hi", body: "Dear {frist_name}" })).toMatchObject({ ok: false, field: "body", error: expect.stringContaining("{frist_name}") });
    // Unit 5.2 (rule 9b): the rep's name and phone are no longer placeholders.
    expect(parseTemplateInput({ subject: "Hi", body: "Best,\n{rep_name}" })).toMatchObject({
      ok: false,
      field: "body",
      error: expect.stringContaining("{rep_name} is no longer used"),
    });
    expect(parseTemplateInput({ subject: "Call {rep_phone}", body: "x" })).toMatchObject({ ok: false, field: "subject" });
    expect(parseTemplateInput({ subject: "Hi", body: "Best,\nProperlyPR\n{company_phone}" })).toMatchObject({ ok: true });
    expect(parseTemplateInput(null)).toMatchObject({ ok: false });
  });

  it("reads a rep's phone as 10 digits; empty clears it", () => {
    expect(parseRepPhone("(415) 555-0100")).toEqual({ ok: true, phone: "4155550100" });
    expect(parseRepPhone("  ")).toEqual({ ok: true, phone: null });
    expect(parseRepPhone("555")).toMatchObject({ ok: false });
  });
});

// --- Templates, stored ------------------------------------------------------------------

describe("templates in email_templates, edited on Settings by admins (rule 7)", () => {
  it("ship in migration 0029 exactly as the code's defaults, one row per step key", async () => {
    const rows = await db().select().from(emailTemplates).orderBy(asc(emailTemplates.key));
    expect(rows.map((r) => r.key).sort()).toEqual([...FOLLOW_UP_TEMPLATE_KEYS].sort());
    for (const row of rows) {
      const key = row.key as (typeof FOLLOW_UP_TEMPLATE_KEYS)[number];
      expect({ subject: row.subject, body: row.body }, key).toEqual(DEFAULT_FOLLOW_UP_TEMPLATES[key]);
      expect(row.updatedById).toBeNull();
    }
    const sql = readFileSync(path.join(process.cwd(), "drizzle/0029_follow_up_templates.sql"), "utf8");
    expect(sql).toMatch(/ON CONFLICT \("key"\) DO NOTHING/);
  });

  it("only admins can list, save or put back a template; a rep's action is refused", async () => {
    session.user = sehar;
    await expect(listFollowUpTemplates()).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveFollowUpTemplate("follow_up.nurture.30", { subject: "x", body: "y" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(resetFollowUpTemplate("follow_up.nurture.30")).rejects.toBeInstanceOf(ForbiddenError);
    expect(await saveFollowUpTemplateAction("follow_up.nurture.30", { subject: "x", body: "y" })).toMatchObject({ ok: false });
    const [row] = await db().select().from(emailTemplates).where(eq(emailTemplates.key, "follow_up.nurture.30"));
    expect(row.subject).toBe(DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.nurture.30"].subject);
  });

  it("an admin saves one (refusing unknown keys and placeholders), sees who edited it, and puts back the default", async () => {
    session.user = admin;
    const listed = await listFollowUpTemplates();
    expect(listed.map((t) => t.key)).toEqual([...FOLLOW_UP_TEMPLATE_KEYS]);
    expect(listed.every((t) => t.isDefault && t.updatedAt === null)).toBe(true);

    await expect(saveFollowUpTemplate("follow_up.nope", { subject: "x", body: "y" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(saveFollowUpTemplate("follow_up.nurture.60", { subject: "x", body: "{oops}" })).rejects.toBeInstanceOf(InvalidInputError);

    await expect(saveFollowUpTemplate("follow_up.nurture.60", { subject: "x", body: "Hi, it's {rep_name}." })).rejects.toBeInstanceOf(InvalidInputError);
    const saved = await saveFollowUpTemplate("follow_up.nurture.60", { subject: "Checking in, {organization}", body: "Hi {first_name}, it's ProperlyPR." });
    expect(saved).toMatchObject({ subject: "Checking in, {organization}", isDefault: false, updatedByName: "Waleed" });
    expect(saved.updatedAt).not.toBeNull();

    const reset = await resetFollowUpTemplate("follow_up.nurture.60");
    expect(reset).toMatchObject({ isDefault: true, ...DEFAULT_FOLLOW_UP_TEMPLATES["follow_up.nurture.60"] });
  });

  it("Your details: each person saves their own phone, nobody else's", async () => {
    session.user = sehar;
    expect(await saveMyPhone("(415) 555-0100")).toEqual({ name: "Sehar", phone: "4155550100" });
    await expect(saveMyPhone("12")).rejects.toBeInstanceOf(InvalidInputError);
    expect(await saveMyPhoneAction("12")).toMatchObject({ ok: false });
    const [emanRow] = await db().select({ phone: users.phone }).from(users).where(eq(users.id, eman.id));
    expect(emanRow.phone).toBeNull();
    session.user = eman;
    expect(await getMyDetails()).toEqual({ name: "Eman", phone: null });
    session.user = sehar;
    expect(await saveMyPhone("")).toEqual({ name: "Sehar", phone: null });
  });
});

// --- Compose from a step --------------------------------------------------------------

describe("the compose panel opened from a step (rule 7)", () => {
  it("starts from the step's template, filled from the lead, signed ProperlyPR with the company phone, never the rep (rule 9b)", async () => {
    const { org, step, lead } = await emailRequestedLead();
    // The rep's own phone (Your details) is never used for an email.
    await saveMyPhone("4155550100");
    const info = await getEmailComposeInfo(lead.id, null, step.id);
    expect(info.step).toMatchObject({
      taskId: step.id,
      title: step.title,
      source: "template",
      templateName: expect.any(String),
      missing: [],
    });
    expect(info.step!.subject).not.toMatch(/\{/);
    expect(info.step!.body).toContain("Hi Maria,");
    expect(info.step!.body).toContain(org.name);
    expect(info.step!.body).not.toContain("Sehar");
    expect(info.step!.body).not.toContain("555-0100");
    expect(info.step!.body).not.toMatch(/\{/);
    // No company phone yet: signed ProperlyPR alone.
    expect(info.step!.body.endsWith("\n\nBest,\nProperlyPR")).toBe(true);

    session.user = admin;
    await saveCompanyPhone("(212) 555-0199");
    session.user = sehar;
    try {
      const again = await getEmailComposeInfo(lead.id, null, step.id);
      expect(again.step!.missing).toEqual([]);
      expect(again.step!.body.endsWith("\n\nBest,\nProperlyPR\n(212) 555-0199")).toBe(true);
      expect(again.step!.body).not.toContain("Sehar");
    } finally {
      session.user = admin;
      await saveCompanyPhone("");
      session.user = sehar;
      await saveMyPhone("");
    }
  });

  it("uses the template as an admin last saved it", async () => {
    const { step, lead } = await emailRequestedLead();
    session.user = admin;
    await saveFollowUpTemplate("follow_up.email_requested.first", { subject: "Deck for {organization}", body: "Hello {first_name}" });
    session.user = sehar;
    const info = await getEmailComposeInfo(lead.id, null, step.id);
    expect(info.step).toMatchObject({ body: "Hello Maria", missing: [] });
    session.user = admin;
    await resetFollowUpTemplate("follow_up.email_requested.first");
  });

  it("opened without a step, offers the lead's open email step; a call step or a gone step fills nothing and says why", async () => {
    const { step, lead } = await emailRequestedLead();
    expect((await getEmailComposeInfo(lead.id)).stepOffer).toEqual({ taskId: step.id, title: step.title, aiDraft: false });

    await completeTask(step.id);
    const [call] = await openSteps(lead.id);
    expect(call.type).toBe("call_back");
    expect(await getEmailComposeInfo(lead.id)).toMatchObject({ stepOffer: null });
    expect(await getEmailComposeInfo(lead.id, null, call.id)).toMatchObject({ step: null, stepNotice: STEP_NO_EMAIL });
    expect(await getEmailComposeInfo(lead.id, null, step.id)).toMatchObject({ step: null, stepNotice: STEP_GONE });
  });
});

// --- Sending from a step ----------------------------------------------------------------

describe("sending from a step (rule 7)", () => {
  it("sends through the shared sender, marks the step done and the engine sets the next one", async () => {
    const { step, lead } = await emailRequestedLead();
    await saveMyPhone("4155550100");
    const info = await getEmailComposeInfo(lead.id, null, step.id);
    const before = google.sent.length;
    const sent = await sendLeadEmail(lead.id, { subject: info.step!.subject, body: info.step!.body }, { step: { taskId: step.id, complete: true } });
    expect(google.sent.length).toBe(before + 1);
    expect(sent.fromEmail).toBe("hunza.k@properlypr.com");
    expect(sent.step).toEqual({ title: step.title, completed: true, note: null });

    const done = await taskRow(step.id);
    expect(done).toMatchObject({ status: "done", completedById: sehar.id });
    const [next] = await openSteps(lead.id);
    expect(next).toMatchObject({ type: "call_back", title: "Email requested: Day 3 call back" });

    const history = await db()
      .select()
      .from(leadStatusHistory)
      .where(eq(leadStatusHistory.leadId, lead.id))
      .orderBy(asc(leadStatusHistory.createdAt));
    const kinds = history.map((r) => r.kind);
    expect(kinds.indexOf("email_sent")).toBeLessThan(kinds.indexOf("task_completed"));
    expect(history.find((r) => r.kind === "task_completed")?.note).toContain(`Done by sending the email “${info.step!.subject}”.`);
  });

  it("unticked, the email goes and the step stays open", async () => {
    const { step, lead } = await emailRequestedLead();
    const sent = await sendLeadEmail(lead.id, { subject: "Pricing", body: "Hi Maria" }, { step: { taskId: step.id, complete: false } });
    expect(sent.step).toMatchObject({ completed: false, note: expect.stringContaining("left open") });
    expect((await taskRow(step.id)).status).toBe("open");
  });

  // Unit 8.3 (rep-workflow-fixes.md 3B): an email step is done only by its email (R05: Complete refuses it), so a
  // replayed Send for a step already done sends nothing again: one delivery per obligation.
  it("a step whose email went already: a replayed Send sends nothing and completes nothing", async () => {
    const { step, lead } = await emailRequestedLead();
    await sendLeadEmail(lead.id, { subject: "Pricing", body: "Hi Maria" }, { step: { taskId: step.id, complete: true } });
    const before = google.sent.length;
    await expect(
      sendLeadEmail(lead.id, { subject: "Pricing", body: "Hi Maria" }, { step: { taskId: step.id, complete: true } }),
    ).rejects.toThrow(STEP_ALREADY_SENT);
    expect(google.sent.length).toBe(before);
    expect(await openSteps(lead.id)).toHaveLength(1);
  });

  it("refuses a draft with a placeholder still in it, before asking Google anything", async () => {
    const { step, lead } = await emailRequestedLead();
    const before = google.calls.length;
    await expect(
      sendLeadEmail(lead.id, { subject: "Pricing", body: "Call us on {company_phone}" }, { step: { taskId: step.id, complete: true } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(google.calls.length).toBe(before);
    expect((await taskRow(step.id)).status).toBe("open");
  });

  it("do-not-email is still refused on the server, and the step stays open", async () => {
    const { step, lead } = await emailRequestedLead();
    await db().update(leads).set({ doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() }).where(eq(leads.id, lead.id));
    const before = google.sent.length;
    await expect(sendLeadEmail(lead.id, { subject: "Pricing", body: "Hi" }, { step: { taskId: step.id, complete: true } })).rejects.toBeInstanceOf(
      DoNotEmailError,
    );
    expect(google.sent.length).toBe(before);
    expect((await taskRow(step.id)).status).toBe("open");
    expect((await getEmailComposeInfo(lead.id, null, step.id)).step).toBeUndefined();
  });

  it("do-not-call is refused on the server too (the flag set behind the engine's back), and the step stays open", async () => {
    const { step, lead } = await emailRequestedLead();
    await db().update(leads).set({ doNotCall: true }).where(eq(leads.id, lead.id));
    const before = google.calls.length;
    await expect(sendLeadEmail(lead.id, { subject: "Pricing", body: "Hi" }, { step: { taskId: step.id, complete: true } })).rejects.toBeInstanceOf(
      DoNotCallError,
    );
    expect(google.calls.length).toBe(before);
    expect((await taskRow(step.id)).status).toBe("open");
    const bell = await loadNotificationSummary(db(), sehar, new Date(Date.now() + 2 * 3600_000));
    expect(bell.items.find((i) => i.id === step.id)?.emailStep ?? null).toBeNull();
  });

  it("another rep's step can't be completed by their email, and they can't open the lead at all", async () => {
    const { step, lead } = await emailRequestedLead();
    session.user = eman;
    await expect(getEmailComposeInfo(lead.id, null, step.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(sendLeadEmail(lead.id, { subject: "x", body: "y" }, { step: { taskId: step.id, complete: true } })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await taskRow(step.id)).status).toBe("open");
  });
});

// --- The lead's follow-up (rule 5) ------------------------------------------------------

describe("the lead's follow-up on the record and slide-over (rule 5)", () => {
  it("no track: says so plainly", async () => {
    const { lead } = await makeLead({ repId: sehar.id });
    expect(await loadLeadFollowUp(db(), sehar, lead.id)).toEqual({ state: "none" });
    expect(NO_FOLLOW_UP_TEXT).toBe("No follow-up running; log an outcome to start one.");
  });

  it("a running track: which, when it started, the steps with the open one due, what comes next, how it ends", async () => {
    const { step, lead } = await emailRequestedLead();
    const view = await loadLeadFollowUp(db(), sehar, lead.id);
    if (view.state !== "active") throw new Error(`expected an active track, got ${view.state}`);
    expect(view.track).toMatchObject({ kind: "email", label: "Email requested", startedByName: "Sehar" });
    expect(view.steps.map((s) => [s.state, s.action, s.templateKey])).toEqual([
      ["open", "email", "follow_up.email_requested.first"],
      ["upcoming", "call", null],
      ["upcoming", "email", "follow_up.email_requested.again"],
      ["upcoming", "call", null],
    ]);
    expect(view.steps[0]).toMatchObject({ taskId: step.id, dueAt: step.dueAt.toISOString(), canManage: true, ownerName: "Sehar" });
    expect(view.endStatus).toBe("nurture");
    expect(view.endText).toMatch(/Nurture/);
    // An admin may act on it; a rep who isn't its owner may not.
    expect((await loadLeadFollowUp(db(), admin, lead.id)).state === "active").toBe(true);
    const asEman = await loadLeadFollowUp(db(), eman, lead.id);
    expect(asEman.state === "active" && asEman.steps[0].canManage).toBe(false);

    await completeTask(step.id);
    const after = await loadLeadFollowUp(db(), sehar, lead.id);
    expect(after.state === "active" && after.steps.map((s) => s.state)).toEqual(["done", "open", "upcoming", "upcoming"]);
  });

  it("a stopped track shows how it ended, from lead_tracks", async () => {
    const { lead } = await emailRequestedLead();
    await changeLeadStatus(lead.id, "interested", "Wants to sign up");
    const view = await loadLeadFollowUp(db(), sehar, lead.id);
    expect(view).toMatchObject({ state: "ended", status: "stopped", track: { label: "Email requested" } });
    expect(view.state === "ended" && view.endedAt).toEqual(expect.any(String));
  });
});

// --- Today, the bell, the record's tasks (rules 5 and 7's entry points) ------------------------

describe("step rows on Today, in the bell and in the record's tasks (rules 5 and 7)", () => {
  it("name the track and the step, and the bell offers the email only when the lead can be emailed", async () => {
    const { step, lead } = await emailRequestedLead();
    const { lead: blocked } = await emailRequestedLead();
    await db().update(leads).set({ doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date() }).where(eq(leads.id, blocked.id));

    const today = await getTodayTasks();
    const row = today.tasks.find((t) => t.task.id === step.id);
    expect(row?.task.step).toEqual({ trackLabel: "Email requested", name: "Send the email within 15 min", templateKey: "follow_up.email_requested.first" });

    const recordTasks = await listLeadTasks(lead.id);
    expect(recordTasks.find((t) => t.id === step.id)?.step?.templateKey).toBe("follow_up.email_requested.first");

    const bell = await loadNotificationSummary(db(), sehar, new Date(Date.now() + 2 * 3600_000));
    const item = bell.items.find((i) => i.id === step.id);
    expect(item).toMatchObject({ followUp: true, title: step.title, emailStep: { toName: "Maria López", toEmail: lead.workingEmail } });
    const blockedItem = bell.items.find((i) => i.leadId === blocked.id);
    expect(blockedItem).toMatchObject({ followUp: true, emailStep: null });

    const [plain] = await db()
      .insert(tasks)
      .values({ leadId: lead.id, organizationId: lead.organizationId, ownerId: sehar.id, createdById: sehar.id, type: "call_back", title: "Ring them", dueAt: new Date() })
      .returning();
    const again = await loadNotificationSummary(db(), sehar, new Date(Date.now() + 2 * 3600_000));
    expect(again.items.find((i) => i.id === plain.id)).toMatchObject({ followUp: false, emailStep: null });
    await db().delete(tasks).where(eq(tasks.id, plain.id));
  });
});
