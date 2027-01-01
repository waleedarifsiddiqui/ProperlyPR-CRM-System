import { and, asc, eq, isNotNull, notInArray } from "drizzle-orm";
import type { Database } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { calls, leadStatusHistory, leadTracks, leads, organizations, tasks } from "@/db/schema";
import { setTestNow, testNowOverride } from "@/lib/clock";
import type { CurrentUser } from "./auth";
import { createPrimaryContactsInTx } from "./contact-store";
import { applyLeadChangeInTx } from "./leads";

/**
 * Unit 8.5 (done rules docs/done/rep-workflow-fixes.md section 5, check 5A;
 * second-walkthrough-runs.md R01): the email-reset case as its own fixture,
 * fictional and isolated, used by the service tests
 * (tests/unit/email-reset-case.test.ts) and by the browser walkthrough
 * through the test-only route POST /api/test/email-reset
 * (tests/e2e/rep-workflow/email-reset-case.spec.ts). It never touches the
 * default seed.
 *
 * What it leaves, on the walkthrough's clock (Thursday, December 31, 2026,
 * US Eastern):
 *  - an organization and its lead, owned by rep A, with no working email and
 *    no published one (Email allowed = Yes, so the missing address is the
 *    only blocker);
 *  - a stale cold step: the imported "Cold call 2" due Friday, December 4, and
 *    the December 4 JustCall call (No answer) that set it, from before the
 *    follow-up engine (no track);
 *  - a 1:37 PM status entry (No answer → Email requested) that logged no
 *    outcome;
 *  - the 1:38 PM outcome (Email requested logged again by A), made by the
 *    real follow-up engine with the test clock (src/lib/clock.ts) fixed at
 *    1:38 PM and put back afterwards, so the request is the engine's own: an
 *    Email requested track and its first step, "Send the email within 15
 *    min", due 1:53 PM ET, owned by A.
 *
 * The rows the engine wrote are dated 1:38 PM (the database's own `now()`
 * default would otherwise date them at the real time). The status change to
 * New and the transfer to rep B at 2:15 PM are left to the test, which makes
 * them through the application.
 */

/** The walkthrough's instants (America/New_York is UTC-5 in December). */
export const EMAIL_RESET_TIMES = {
  /** When the organization was imported. */
  importedAt: new Date("2026-12-01T15:00:00Z"),
  /** The stale cold call: Friday, December 4, 11:00 AM ET. */
  coldCallAt: new Date("2026-12-04T16:00:00Z"),
  /** The stored cold step's due date (history once the request is open). */
  coldStepDate: "2026-12-04",
  coldStepTitle: "Cold call 2",
  /** The status entry: Thursday, December 31, 1:37 PM ET. */
  statusEntryAt: new Date("2026-12-31T18:37:00Z"),
  /** The outcome that started the request: 1:38 PM ET. */
  requestStartedAt: new Date("2026-12-31T18:38:00Z"),
  /** Its deadline, 15 minutes later: 1:53 PM ET. */
  requestDueAt: new Date("2026-12-31T18:53:00Z"),
  /** Status to New and transfer A → B: 2:15 PM ET. */
  resetAt: new Date("2026-12-31T19:15:00Z"),
  /** The check: 3:29 PM ET, 96 minutes after the deadline. */
  checkAt: new Date("2026-12-31T20:29:00Z"),
  lateMinutes: 96,
} as const;

export interface EmailResetScenario {
  leadId: string;
  organizationId: string;
  organizationName: string;
  /** The request: the Email requested track's first step. */
  taskId: string;
  trackId: string;
  dueAt: string;
}

/**
 * Builds the fixture above for rep A (`repA`, an approved rep). `label`
 * makes the organization's name unique ("Email Reset Case <label>");
 * `phone` is the lead's ten-digit number.
 */
export async function seedEmailResetScenario(
  db: Database,
  { label, repA, phone }: { label: string; repA: CurrentUser; phone: string },
): Promise<EmailResetScenario> {
  const T = EMAIL_RESET_TIMES;
  const organizationName = `Email Reset Case ${label}`;
  const [org] = await db
    .insert(organizations)
    .values({
      name: organizationName,
      industry: "Nonprofit",
      mailingAddress: "1 TEST ST, TRENTON, NJ 08608",
      assignedRepId: repA.id,
      createdAt: T.importedAt,
    })
    .returning();
  const [lead] = await insertLeads(db, {
    organizationId: org.id,
    personName: "Riley Example",
    contactRole: "Executive Director",
    phone,
    // The missing address: no working email and no published one.
    workingEmail: null,
    publishedEmailCandidate: null,
    emailAllowed: "yes",
    workTab: "Cold Call Sequence",
    status: "new",
    // The stale cold step (imported work-tab text; history once an obligation exists).
    nextStep: T.coldStepTitle,
    dueDate: T.coldStepDate,
    assignedRepId: repA.id,
    createdAt: T.importedAt,
    ...leadSourceColumns("csv", "email-reset-case.csv", null),
  }).returning();
  await createPrimaryContactsInTx(db, [lead.id], null);
  await db.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind: "status_change",
    fromStatus: null,
    toStatus: "new",
    source: "import",
    createdAt: T.importedAt,
  });

  // December 4: the cold call JustCall reported (No answer), from before the follow-up engine: no track.
  await db.insert(calls).values({
    source: "justcall",
    justcallCallId: `email-reset-${lead.id}-dec4`,
    direction: "outgoing",
    contactPhone: phone,
    agentEmail: repA.email,
    agentName: repA.name,
    agentUserId: repA.id,
    matchStatus: "matched",
    leadId: lead.id,
    startedAt: T.coldCallAt,
    endedAt: new Date(T.coldCallAt.getTime() + 30_000),
    durationSeconds: 30,
    disposition: "No Answer",
    handledDisposition: "No Answer",
  });
  await db.update(leads).set({ status: "no_answer" }).where(eq(leads.id, lead.id));
  await db.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind: "status_change",
    fromStatus: "new",
    toStatus: "no_answer",
    source: "justcall",
    note: `JustCall disposition 'No Answer'. Next step: ${T.coldStepTitle} (Dec 4).`,
    createdAt: T.coldCallAt,
  });

  // 1:37 PM: the status entry (No answer → Email requested), which logged no outcome.
  await db.update(leads).set({ status: "email_requested" }).where(eq(leads.id, lead.id));
  await db.insert(leadStatusHistory).values({
    leadId: lead.id,
    kind: "status_change",
    fromStatus: "no_answer",
    toStatus: "email_requested",
    changedById: repA.id,
    source: "manual",
    createdAt: T.statusEntryAt,
  });

  // 1:38 PM: Email requested logged again by A, through the real engine on a clock fixed at 1:38 PM.
  const rowsBefore = (await db.select({ id: leadStatusHistory.id }).from(leadStatusHistory).where(eq(leadStatusHistory.leadId, lead.id))).map(
    (r) => r.id,
  );
  const previous = testNowOverride();
  // The test clock (src/lib/clock.ts) is only there where the test routes are on (E2E_TEST_ROUTES=1). It is one
  // value for the whole test server, so a request arriving while this runs also sees 1:38 PM: the specs that use
  // the fixture run in the isolated, one-test-at-a-time rep-workflow project.
  if (!setTestNow(T.requestStartedAt)) throw new Error("The email-reset fixture needs the test clock (E2E_TEST_ROUTES=1).");
  try {
    await db.transaction((tx) =>
      applyLeadChangeInTx(
        tx,
        repA,
        lead.id,
        (current) => ({
          set: {},
          history: { kind: "status_change", fromStatus: current.status, toStatus: current.status, source: "manual", note: null },
        }),
        { outcome: { at: T.requestStartedAt, byUserId: repA.id } },
      ),
    );
  } finally {
    setTestNow(previous);
  }

  // Date the engine's rows at 1:38 PM, keeping their order (a few milliseconds apart, as the engine spaces them).
  const newRows = await db
    .select({ id: leadStatusHistory.id })
    .from(leadStatusHistory)
    .where(and(eq(leadStatusHistory.leadId, lead.id), notInArray(leadStatusHistory.id, rowsBefore)))
    .orderBy(asc(leadStatusHistory.createdAt), asc(leadStatusHistory.id));
  for (const [i, row] of newRows.entries()) {
    await db
      .update(leadStatusHistory)
      .set({ createdAt: new Date(T.requestStartedAt.getTime() + i * 3) })
      .where(eq(leadStatusHistory.id, row.id));
  }
  await db.update(leadTracks).set({ createdAt: T.requestStartedAt, updatedAt: T.requestStartedAt }).where(eq(leadTracks.leadId, lead.id));
  await db
    .update(tasks)
    .set({ createdAt: T.requestStartedAt, updatedAt: T.requestStartedAt, assignedAt: T.requestStartedAt })
    .where(eq(tasks.leadId, lead.id));

  const open = await db
    .select({ id: tasks.id, trackId: tasks.trackId, dueAt: tasks.dueAt, type: tasks.type, ownerId: tasks.ownerId })
    .from(tasks)
    .where(and(eq(tasks.leadId, lead.id), eq(tasks.status, "open"), isNotNull(tasks.trackId)));
  const [step] = open;
  if (open.length !== 1 || !step.trackId || step.type !== "send_info" || step.ownerId !== repA.id || step.dueAt.getTime() !== T.requestDueAt.getTime()) {
    throw new Error(`The email-reset fixture expected one Send info step for rep A due 1:53 PM ET; got ${JSON.stringify(open)}.`);
  }
  return {
    leadId: lead.id,
    organizationId: org.id,
    organizationName,
    taskId: step.id,
    trackId: step.trackId,
    dueAt: step.dueAt.toISOString(),
  };
}
