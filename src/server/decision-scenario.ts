import { createHash } from "node:crypto";
import type { Database } from "@/db/client";
import { insertLeads, leadSourceColumns, type SourcedLeadInsert } from "@/db/lead-insert";
import { calls, importBatches, leadStatusHistory, leadTracks, organizations, reviewItems, tasks, users } from "@/db/schema";
import type { LeadStatus } from "@/lib/status-values";
import { createPrimaryContactsInTx } from "./contact-store";

/**
 * Unit 8.2 (docs/done/rep-workflow-fixes.md section 2, check 2A): the named
 * seed scenario "decision-list", a deterministic local fixture of the
 * walkthrough's 49 leads without a next step plus 13 controls (62
 * organizations), all fictional. The 49, one displayed reason each:
 *
 * | Label           | Reason                                   | Count |
 * | ATT-A01..A20    | Called before, nothing scheduled (rep A) |    20 |
 * | ATT-B01..B18    | Called before, nothing scheduled (rep B) |    18 |
 * | OS1..OS3        | Overdue stored step, no open task        |     3 |
 * | NO1..NO2        | No rep owns the lead                     |     2 |
 * | RI1..RI2        | An open Review item                      |     2 |
 * | SA1             | Old agreed time, no open task            |     1 |
 * | NU1..NU3        | Not interested / Nurture, nothing sched. |     3 |
 *
 * The 38 carry their history in the ways real data does: a JustCall call
 * with a disposition, one without (Outcome unknown), a timeline-only logged
 * outcome on a lead since reset to New, a call started from the CRM plus
 * JustCall's record of the same call (a duplicate event), and a stopped
 * follow-up track. The 13 controls (C01..C13) have active work or an
 * exclusion (never called, open step, email due, callback, meeting, Closed
 * for now, Won, do not call, Trash, running nurture, Interested with its
 * default step, a paused step, a do-not-call phone match), so none of them
 * is "without a next step".
 *
 * IDs are derived from the scenario key and the row label (a SHA-1 shaped
 * as a UUID), so one key always gives the same IDs (the report quotes key
 * "8.2"), and each test seeds its own copy under its own key without
 * colliding with the shared e2e database. Users get their own addresses per
 * key, with tours off.
 *
 * "first-calls" (check 2F's positive control): 46 New leads for one rep, 45
 * in Review (called before) and one with an open Day 3 follow-up; `control`
 * adds one verified, owned, callable, never-attempted lead.
 *
 * Test-only: reached through POST /api/test/scenario (E2E_TEST_ROUTES=1) and
 * the Vitest suites; never the default seed.
 */

export const DECISION_SCENARIO_NOW = "2027-01-01T16:50:00.000Z";

export function scenarioId(key: string, label: string): string {
  const hex = createHash("sha1").update(`properlypr-8.2:${key}:${label}`).digest("hex");
  // Version 5 and RFC 4122 variant bits, so it reads as a valid UUID.
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

function slug(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "default";
}

export interface ScenarioUser {
  id: string;
  email: string;
  name: string;
}

export interface DecisionScenario {
  key: string;
  batchId: string;
  prefix: string;
  manager: ScenarioUser;
  repA: ScenarioUser;
  repB: ScenarioUser;
  /** Label → lead id. */
  leads: Record<string, string>;
  /** Label → organization name. */
  names: Record<string, string>;
  /** The open Review items of RI1 and RI2 (and C13's do-not-call phone match). */
  items: Record<string, string>;
  groups: {
    attemptedA: string[];
    attemptedB: string[];
    staleStep: string[];
    noOwner: string[];
    reviewItem: string[];
    staleAgreement: string[];
    nurture: string[];
    controls: string[];
    extra: string[];
  };
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** 9:00 AM ET, Dec 1, 2026: history is dated from here. */
const BASE = Date.UTC(2026, 11, 1, 14, 0);

const FICTIONAL = [
  "Harbor Arts",
  "Bluebird Literacy",
  "Cedar Youth League",
  "Juniper Food Shelf",
  "Lantern Music School",
  "Meadow Animal Rescue",
  "Northgate Tenants",
  "Orchard Health Fund",
  "Pinecrest Scholars",
  "Quarry Theatre",
  "Riverbend Seniors",
  "Saltmarsh Trust",
  "Tidewater Clinic",
  "Upland Reading Room",
  "Valley Garden Club",
  "Willow Shelter",
];
const AREA_CODES = ["212", "312", "415", "602", "303", "617", "713", "206"];

interface Row {
  label: string;
  status: LeadStatus;
  rep: "A" | "B" | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  nextStep?: string | null;
  dueDate?: string | null;
  agreedTime?: Date | null;
  doNotCall?: boolean;
  doNotEmail?: boolean;
  emailAllowed?: "yes" | "no" | "unknown";
  deleted?: boolean;
}

export async function seedDecisionScenario(
  db: Database,
  { key = "8.2", extraAttempted = 0 }: { key?: string; extraAttempted?: number } = {},
): Promise<DecisionScenario> {
  const s = slug(key);
  const id = (label: string) => scenarioId(key, label);
  const prefix = `DL ${key}`;
  const person = (who: string, name: string, role: "admin" | "rep"): typeof users.$inferInsert & ScenarioUser => ({
    id: id(`user:${who}`),
    email: `dl.${s}.${who}@properlypr.com`,
    name,
    role,
    status: "approved",
    approvedAt: new Date(BASE - 30 * DAY),
    toursEnabled: false,
  });
  const manager = person("manager", `Manager ${key}`, "admin");
  const repA = person("rep-a", `Rep A ${key}`, "rep");
  const repB = person("rep-b", `Rep B ${key}`, "rep");
  await db.insert(users).values([manager, repA, repB]).onConflictDoNothing();
  const repId = (rep: "A" | "B" | null) => (rep === "A" ? repA.id : rep === "B" ? repB.id : null);

  const batchId = id("batch");
  await db
    .insert(importBatches)
    .values({ id: batchId, fileName: `decision-scenario-${s}.csv`, uploadedById: manager.id, rowCount: 62, importedCount: 62 })
    .onConflictDoNothing();

  const rows: Row[] = [];
  for (let i = 1; i <= 20; i++) rows.push({ label: `ATT-A${String(i).padStart(2, "0")}`, status: "new", rep: "A" });
  for (let i = 1; i <= 18; i++) rows.push({ label: `ATT-B${String(i).padStart(2, "0")}`, status: "new", rep: "B" });
  for (let i = 1; i <= extraAttempted; i++) rows.push({ label: `ATT-X${String(i).padStart(3, "0")}`, status: "new", rep: "A" });
  rows.push(
    { label: "OS1", status: "new", rep: "A", nextStep: "Day 3 follow-up call", dueDate: "2026-12-28" },
    { label: "OS2", status: "new", rep: "A", nextStep: "Send the program overview", dueDate: "2026-12-29" },
    { label: "OS3", status: "new", rep: "B", nextStep: "Day 5 final call", dueDate: "2026-12-30" },
    { label: "NO1", status: "new", rep: null },
    { label: "NO2", status: "new", rep: null },
    { label: "RI1", status: "new", rep: "A" },
    { label: "RI2", status: "new", rep: "B" },
    // 2:30 PM ET, Dec 30, 2026: passed, nothing open, nothing recorded about it.
    { label: "SA1", status: "new", rep: "B", agreedTime: new Date("2026-12-30T19:30:00.000Z") },
    { label: "NU1", status: "not_interested", rep: "A" },
    { label: "NU2", status: "nurture", rep: "B" },
    { label: "NU3", status: "not_interested", rep: "A" },
    { label: "C01", status: "new", rep: "A" },
    { label: "C02", status: "new", rep: "A" },
    { label: "C03", status: "email_requested", rep: "B" },
    { label: "C04", status: "callback_requested", rep: "A", agreedTime: new Date("2027-01-04T15:00:00.000Z") },
    { label: "C05", status: "meeting_booked", rep: "B", agreedTime: new Date("2027-01-05T16:00:00.000Z") },
    { label: "C06", status: "closed_for_now", rep: "A" },
    { label: "C07", status: "won", rep: "B" },
    { label: "C08", status: "do_not_call", rep: "A", doNotCall: true },
    { label: "C09", status: "new", rep: "B", deleted: true },
    { label: "C10", status: "nurture", rep: "A" },
    { label: "C11", status: "interested", rep: "B" },
    { label: "C12", status: "no_answer", rep: "A" },
    { label: "C13", status: "new", rep: "B" },
  );

  const names: Record<string, string> = {};
  const leadIds: Record<string, string> = {};
  const orgRows: (typeof organizations.$inferInsert)[] = [];
  const leadRows: SourcedLeadInsert[] = [];
  rows.forEach((row, index) => {
    const orgId = id(`org:${row.label}`);
    const leadId = id(`lead:${row.label}`);
    const name = `${prefix} ${row.label} ${FICTIONAL[index % FICTIONAL.length]}`;
    names[row.label] = name;
    leadIds[row.label] = leadId;
    const area = AREA_CODES[index % AREA_CODES.length];
    const phone = row.phone === undefined ? `${area}555${String(1000 + index).slice(-4)}` : row.phone;
    const deletedAt = row.deleted ? new Date(BASE + 20 * DAY) : null;
    orgRows.push({
      id: orgId,
      name,
      industry: "Nonprofit",
      mailingAddress: row.address ?? null,
      assignedRepId: repId(row.rep),
      importBatchId: batchId,
      deletedAt,
      createdAt: new Date(BASE - 20 * DAY),
    });
    // A few without a working email, a couple marked do not email, one with Email allowed = No.
    const noEmail = index % 7 === 3;
    leadRows.push({
      id: leadId,
      organizationId: orgId,
      personName: `Contact ${row.label}`,
      contactRole: "Executive Director",
      phone,
      workingEmail: row.email === undefined ? (noEmail ? null : `contact.${row.label.toLowerCase()}@example.org`) : row.email,
      emailAllowed: row.emailAllowed ?? (index % 11 === 5 ? "no" : "yes"),
      ...(row.doNotEmail || index % 13 === 8 ? { doNotEmail: true, doNotEmailReason: "unsubscribed", doNotEmailAt: new Date(BASE + 2 * DAY) } : {}),
      workTab: "Cold Call Sequence",
      status: row.status,
      doNotCall: row.doNotCall ?? false,
      nextStep: row.nextStep ?? null,
      dueDate: row.dueDate ?? null,
      agreedTime: row.agreedTime ?? null,
      assignedRepId: repId(row.rep),
      deletedAt,
      createdAt: new Date(BASE - 20 * DAY),
      ...leadSourceColumns("csv", `decision-scenario-${s}.csv`, manager.id),
    });
  });
  await db.insert(organizations).values(orgRows).onConflictDoNothing();
  await insertLeads(db, leadRows).onConflictDoNothing();
  await createPrimaryContactsInTx(db, Object.values(leadIds), null);

  const history: (typeof leadStatusHistory.$inferInsert)[] = [];
  const callRows: (typeof calls.$inferInsert)[] = [];
  const trackRows: (typeof leadTracks.$inferInsert)[] = [];
  const taskRows: (typeof tasks.$inferInsert)[] = [];
  const itemRows: (typeof reviewItems.$inferInsert)[] = [];
  rows.forEach((row, index) => {
    const leadId = leadIds[row.label];
    const orgId = id(`org:${row.label}`);
    const rep = repId(row.rep);
    // The import's first row, then the assignment (when it had a rep).
    history.push({ leadId, kind: "status_change", fromStatus: null, toStatus: "new", source: "import", createdAt: new Date(BASE - 20 * DAY) });
    if (rep) {
      history.push({ leadId, kind: "assignment", fromStatus: "new", toStatus: "new", source: "manual", changedById: manager.id, note: "Assigned", createdAt: new Date(BASE - 10 * DAY + index * HOUR) });
    }
    const at = (hours: number) => new Date(BASE + index * 7 * HOUR + hours * HOUR);
    const attempted = row.label.startsWith("ATT-") || ["C02", "C06", "C07", "C09", "C12", "C13"].includes(row.label);
    if (attempted) {
      const style = index % 5;
      const agent = rep ? (rep === repA.id ? repA : repB) : null;
      if (style === 0) {
        callRows.push({
          source: "justcall",
          justcallCallId: id(`call:${row.label}`),
          direction: "outgoing",
          contactPhone: null,
          agentEmail: agent?.email ?? null,
          agentUserId: agent?.id ?? null,
          matchStatus: "matched",
          leadId,
          startedAt: at(2),
          endedAt: at(2.05),
          durationSeconds: 40,
          disposition: "Outcome: No answer",
          handledDisposition: "Outcome: No answer",
        });
      } else if (style === 1) {
        // A call with no disposition: the outcome is unknown.
        callRows.push({ source: "justcall", justcallCallId: id(`call:${row.label}`), direction: "outgoing", agentUserId: agent?.id ?? null, matchStatus: "matched", leadId, startedAt: at(3), durationSeconds: 12 });
      } else if (style === 2) {
        // Timeline only: No answer logged, then reset to New by hand (a previously contacted lead still labeled New).
        history.push({ leadId, kind: "status_change", fromStatus: "new", toStatus: "no_answer", source: "manual", changedById: rep, logsOutcome: true, createdAt: at(4) });
        history.push({ leadId, kind: "status_change", fromStatus: "no_answer", toStatus: "new", source: "manual", changedById: rep, note: "Reset to New", createdAt: at(4.5) });
      } else if (style === 3) {
        // A call started from the CRM and JustCall's record of the same call (and a repeat of that event): one attempt.
        history.push({ leadId, kind: "justcall_call", fromStatus: "new", toStatus: "new", source: "manual", changedById: rep, note: "Call started from the CRM", createdAt: at(5) });
        callRows.push({
          source: "justcall",
          justcallCallId: id(`call:${row.label}`),
          direction: "outgoing",
          agentUserId: agent?.id ?? null,
          matchStatus: "matched",
          leadId,
          startedAt: new Date(at(5).getTime() + 40_000),
          durationSeconds: 95,
          disposition: "Outcome: Voicemail",
        });
        callRows.push({ source: "sales_dialer", justcallCallId: id(`call2:${row.label}`), direction: "outgoing", agentUserId: agent?.id ?? null, matchStatus: "matched", leadId, startedAt: new Date(at(5).getTime() + 60_000), durationSeconds: 95 });
      } else {
        // A No answer logged, whose track was stopped when the status went back to New.
        history.push({ leadId, kind: "status_change", fromStatus: "new", toStatus: "no_answer", source: "manual", changedById: rep, logsOutcome: true, createdAt: at(6) });
        history.push({ leadId, kind: "status_change", fromStatus: "no_answer", toStatus: "new", source: "manual", changedById: rep, createdAt: at(30) });
        trackRows.push({
          id: id(`track:${row.label}`),
          leadId,
          kind: "no_answer",
          status: "stopped",
          dayOne: "2026-12-05",
          stepIndex: 1,
          lastAttemptAt: at(6),
          startedById: rep,
          endedAt: at(30),
          endReason: "Stopped: the status went back to New.",
          createdAt: at(6),
        });
      }
    }
    switch (row.label) {
      case "RI1":
        itemRows.push({ id: id("item:RI1"), organizationId: orgId, leadId, reason: "duplicate_phone", details: { note: "Shares its phone with another organization" }, createdAt: new Date(BASE + 3 * DAY) });
        break;
      case "RI2":
        itemRows.push({ id: id("item:RI2"), organizationId: orgId, leadId, reason: "email_bounced", details: { note: "The working email bounced" }, createdAt: new Date(BASE + 4 * DAY) });
        break;
      case "NU1":
        history.push({ leadId, kind: "status_change", fromStatus: "new", toStatus: "not_interested", source: "manual", changedById: repA.id, logsOutcome: true, note: "Budget frozen until the spring.", createdAt: new Date(BASE + 2 * DAY) });
        // A deliberate pause: the nurture was stopped by hand, and stays stopped.
        trackRows.push({
          id: id("track:NU1"),
          leadId,
          kind: "nurture",
          variant: "after_not_interested",
          status: "stopped",
          dayOne: "2026-12-03",
          startedById: repA.id,
          endedAt: new Date(BASE + 5 * DAY),
          endReason: "Stopped by hand: paused until the new budget year.",
          createdAt: new Date(BASE + 2 * DAY),
        });
        break;
      case "NU2":
        history.push({ leadId, kind: "status_change", fromStatus: "new", toStatus: "nurture", source: "manual", changedById: repB.id, logsOutcome: true, note: "Bad timing: call after the gala.", createdAt: new Date(BASE + 6 * DAY) });
        break;
      case "NU3":
        history.push({ leadId, kind: "status_change", fromStatus: null, toStatus: "not_interested", source: "import", note: "Imported as Not interested.", createdAt: new Date(BASE - 19 * DAY) });
        break;
      case "C02":
        // The Day 3 follow-up still open on a New lead.
        taskRows.push({ id: id("task:C02"), leadId, organizationId: orgId, ownerId: repA.id, createdById: repA.id, type: "follow_up", title: "Day 3 follow-up", dueAt: new Date("2027-01-03T15:00:00.000Z"), status: "open" });
        break;
      case "C03":
        taskRows.push({ id: id("task:C03"), leadId, organizationId: orgId, ownerId: repB.id, createdById: repB.id, type: "send_info", title: "Send info", dueAt: new Date("2027-01-01T18:53:00.000Z"), status: "open" });
        break;
      case "C04":
        trackRows.push({ id: id("track:C04"), leadId, kind: "callback", status: "active", dayOne: "2027-01-01", startedById: repA.id, createdAt: new Date(BASE + 25 * DAY) });
        taskRows.push({ id: id("task:C04"), leadId, organizationId: orgId, ownerId: repA.id, type: "call_back", title: "Call back at the agreed time", dueAt: new Date("2027-01-04T15:00:00.000Z"), status: "open", trackId: id("track:C04"), trackStep: 0 });
        break;
      case "C10":
        trackRows.push({ id: id("track:C10"), leadId, kind: "nurture", status: "active", dayOne: "2026-12-10", startedById: repA.id, createdAt: new Date(BASE + 9 * DAY) });
        taskRows.push({ id: id("task:C10"), leadId, organizationId: orgId, ownerId: repA.id, type: "follow_up", title: "Nurture check-in", dueAt: new Date("2027-01-09T15:00:00.000Z"), status: "open", trackId: id("track:C10"), trackStep: 0 });
        break;
      case "C11":
        taskRows.push({ id: id("task:C11"), leadId, organizationId: orgId, ownerId: repB.id, type: "follow_up", title: "Interested: next step", dueAt: new Date("2027-01-02T15:00:00.000Z"), status: "open", defaultStep: "interested" });
        break;
      case "C12":
        trackRows.push({ id: id("track:C12"), leadId, kind: "no_answer", status: "paused", dayOne: "2026-12-20", startedById: repA.id, pausedAt: new Date(BASE + 28 * DAY), pausedBy: "Contact C12", createdAt: new Date(BASE + 19 * DAY) });
        taskRows.push({ id: id("task:C12"), leadId, organizationId: orgId, ownerId: repA.id, type: "call_back", title: "Day 3 call", dueAt: new Date("2026-12-31T15:00:00.000Z"), status: "open", trackId: id("track:C12"), trackStep: 1, pausedAt: new Date(BASE + 28 * DAY) });
        break;
      case "C13":
        itemRows.push({ id: id("item:C13"), organizationId: orgId, leadId, reason: "dnc_phone", details: { note: "Phone matches a do-not-call lead" }, createdAt: new Date(BASE + 8 * DAY) });
        break;
    }
  });
  if (history.length) await db.insert(leadStatusHistory).values(history);
  if (callRows.length) await db.insert(calls).values(callRows).onConflictDoNothing();
  if (trackRows.length) await db.insert(leadTracks).values(trackRows).onConflictDoNothing();
  if (taskRows.length) await db.insert(tasks).values(taskRows).onConflictDoNothing();
  if (itemRows.length) await db.insert(reviewItems).values(itemRows).onConflictDoNothing();

  const labels = (p: (l: string) => boolean) => rows.map((r) => r.label).filter(p);
  return {
    key,
    batchId,
    prefix,
    manager: { id: manager.id, email: manager.email, name: manager.name },
    repA: { id: repA.id, email: repA.email, name: repA.name },
    repB: { id: repB.id, email: repB.email, name: repB.name },
    leads: leadIds,
    names,
    items: { RI1: id("item:RI1"), RI2: id("item:RI2"), C13: id("item:C13") },
    groups: {
      attemptedA: labels((l) => l.startsWith("ATT-A")),
      attemptedB: labels((l) => l.startsWith("ATT-B")),
      staleStep: labels((l) => l.startsWith("OS")),
      noOwner: labels((l) => l.startsWith("NO")),
      reviewItem: labels((l) => l.startsWith("RI")),
      staleAgreement: labels((l) => l.startsWith("SA")),
      nurture: labels((l) => l.startsWith("NU")),
      controls: labels((l) => /^C\d\d$/.test(l)),
      extra: labels((l) => l.startsWith("ATT-X")),
    },
  };
}

export interface FirstCallsScenario {
  key: string;
  batchId: string;
  rep: ScenarioUser;
  newLeads: string[];
  followUpLead: string;
  controlLead: string | null;
}

/** Check 2F: 46 New leads, 45 called before (Review) and one with an open Day 3 follow-up; `control` adds one fresh lead. */
export async function seedFirstCallsScenario(db: Database, { key = "8.2-2F", control = false }: { key?: string; control?: boolean } = {}): Promise<FirstCallsScenario> {
  const s = slug(key);
  const id = (label: string) => scenarioId(key, label);
  const rep = { id: id("user:rep"), email: `dl.${s}.rep@properlypr.com`, name: `Rep F ${key}` };
  await db
    .insert(users)
    .values({ ...rep, role: "rep", status: "approved", approvedAt: new Date(BASE - 30 * DAY), toursEnabled: false })
    .onConflictDoNothing();
  const batchId = id("batch");
  await db.insert(importBatches).values({ id: batchId, fileName: `first-calls-${s}.csv`, rowCount: 47 }).onConflictDoNothing();
  const labels = Array.from({ length: 46 }, (_, i) => `N${String(i + 1).padStart(2, "0")}`);
  if (control) labels.push("CTRL");
  const orgRows: (typeof organizations.$inferInsert)[] = [];
  const leadRows: SourcedLeadInsert[] = [];
  labels.forEach((label, index) => {
    orgRows.push({ id: id(`org:${label}`), name: `FC ${key} ${label} ${FICTIONAL[index % FICTIONAL.length]}`, industry: "Nonprofit", assignedRepId: rep.id, importBatchId: batchId });
    leadRows.push({
      id: id(`lead:${label}`),
      organizationId: id(`org:${label}`),
      personName: `Contact ${label}`,
      phone: `${AREA_CODES[index % AREA_CODES.length]}556${String(1000 + index).slice(-4)}`,
      workingEmail: `fc.${label.toLowerCase()}@example.org`,
      emailAllowed: "yes",
      status: "new",
      assignedRepId: rep.id,
      ...leadSourceColumns("csv", `first-calls-${s}.csv`, null),
    });
  });
  await db.insert(organizations).values(orgRows).onConflictDoNothing();
  await insertLeads(db, leadRows).onConflictDoNothing();
  await createPrimaryContactsInTx(db, labels.map((l) => id(`lead:${l}`)), null);
  const history: (typeof leadStatusHistory.$inferInsert)[] = [];
  labels.forEach((label, index) => {
    const leadId = id(`lead:${label}`);
    history.push({ leadId, kind: "status_change", fromStatus: null, toStatus: "new", source: "import", createdAt: new Date(BASE - 5 * DAY) });
    if (label === "CTRL") return;
    // Every one of the 46 was called once (a logged No answer, since reset to New).
    history.push({ leadId, kind: "status_change", fromStatus: "new", toStatus: "no_answer", source: "manual", changedById: rep.id, logsOutcome: true, createdAt: new Date(BASE + index * HOUR) });
    history.push({ leadId, kind: "status_change", fromStatus: "no_answer", toStatus: "new", source: "manual", changedById: rep.id, createdAt: new Date(BASE + index * HOUR + 30 * 60_000) });
  });
  await db.insert(leadStatusHistory).values(history);
  // N46: the one with a Day 3 follow-up still open.
  await db
    .insert(tasks)
    .values({ id: id("task:N46"), leadId: id("lead:N46"), organizationId: id("org:N46"), ownerId: rep.id, type: "follow_up", title: "Day 3 follow-up", dueAt: new Date("2027-01-03T15:00:00.000Z"), status: "open" })
    .onConflictDoNothing();
  return {
    key,
    batchId,
    rep,
    newLeads: labels.filter((l) => l !== "CTRL").map((l) => id(`lead:${l}`)),
    followUpLead: id("lead:N46"),
    controlLead: control ? id("lead:CTRL") : null,
  };
}
