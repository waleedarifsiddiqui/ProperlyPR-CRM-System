import { inArray } from "drizzle-orm";
import type { Database } from "@/db/client";
import { insertLeads, leadSourceColumns } from "@/db/lead-insert";
import { leads, leadStatusHistory, organizations, users } from "@/db/schema";
import type { LeadStatus } from "@/lib/status-values";
import { createPrimaryContactsInTx } from "@/server/contact-store";

/**
 * Unit 8.7 (docs/done/rep-workflow-fixes.md section 7, checks 7A–7C): the
 * return-to-results fixture as a named scenario, "return-to-results".
 *
 * 62 fictional organizations, one lead each, all owned by rep A. 46 are New;
 * the other 16 (every fourth row, and the last) are Interested, so they also
 * make up the Interested Leads list. Names are `<prefix> Org 01` … `Org 62`,
 * so sorting by organization gives a known order, and the prefix (made from
 * `token`, letters only) keeps one run's rows apart from every other test's:
 * a search for the prefix is the scenario's whole list.
 *
 * It also makes rep B (owns nothing here) and a manager (an admin), each
 * new (a token already used is refused), approved and with the first-run
 * tours off, so a browser test can sign in as
 * any of the three. Nothing here depends on the time of day: no due dates,
 * agreed times or tasks, so the order and the counts are the same at any
 * clock.
 *
 * Used by POST /api/test/seed { "scenario": "return-to-results", "token" }
 * (src/server/seed-scenarios.ts) and by tests/unit/return-to-results.test.ts.
 */

export const RETURN_TO_RESULTS_SCENARIO = "return-to-results";

export const RETURN_TO_RESULTS_TOTAL = 62;
export const RETURN_TO_RESULTS_NEW = 46;

export interface ScenarioUser {
  id: string;
  email: string;
  name: string;
}

export interface ScenarioLead {
  leadId: string;
  organizationId: string;
  name: string;
  status: LeadStatus;
  /** 1-based place in the list sorted by organization name, A to Z. */
  row: number;
}

export interface ReturnToResultsScenario {
  scenario: typeof RETURN_TO_RESULTS_SCENARIO;
  token: string;
  /** Every organization's name starts with this; search for it to see the scenario's list. */
  prefix: string;
  repA: ScenarioUser;
  repB: ScenarioUser;
  manager: ScenarioUser;
  /** All 62, in organization-name order (A to Z). */
  leads: ScenarioLead[];
}

/** Row n's status: every fourth row and the last are Interested (16), the rest New (46). */
export function scenarioStatus(row: number): LeadStatus {
  return row % 4 === 0 || row === RETURN_TO_RESULTS_TOTAL ? "interested" : "new";
}

/** A token of 4 to 24 letters (the list's search reads digits as a phone number), lower-cased; anything else is refused. */
export function cleanScenarioToken(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z]{4,24}$/i.test(value)) return null;
  return value.toLowerCase();
}

/** A token already used on this database: its people exist, so a second copy would mix two fixtures under one prefix. */
export class ScenarioTokenUsedError extends Error {}

/** Postgres's unique_violation (23505), as the driver or Drizzle (in `cause`) reports it. */
function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

export async function seedReturnToResults(db: Database, { token }: { token: string }): Promise<ReturnToResultsScenario> {
  const clean = cleanScenarioToken(token);
  if (!clean) throw new Error("The return-to-results scenario needs a token of 4 to 24 letters.");
  const prefix = `Rtr ${clean}`;
  const now = new Date();

  const people = [
    { key: "a", name: `Rep A ${clean}`, role: "rep" as const },
    { key: "b", name: `Rep B ${clean}`, role: "rep" as const },
    { key: "m", name: `Manager ${clean}`, role: "admin" as const },
  ].map((p) => ({ ...p, email: `rtr.${p.key}.${clean}@properlypr.com` }));

  return db.transaction(async (tx) => {
    const values = people.map((p) => ({
      email: p.email,
      name: p.name,
      role: p.role,
      status: "approved" as const,
      approvedAt: now,
      // A fresh user gets a first-run tour card on every screen; these are test people.
      toursEnabled: false,
    }));
    const taken = await tx.select({ id: users.id }).from(users).where(inArray(users.email, people.map((p) => p.email))).limit(1);
    if (taken.length > 0) throw new ScenarioTokenUsedError(`The token "${clean}" was used already; pick another.`);
    try {
      await tx.insert(users).values(values);
    } catch (error) {
      // Two requests with the same new token at once: the second meets the first's people here.
      if (isUniqueViolation(error)) throw new ScenarioTokenUsedError(`The token "${clean}" was used already; pick another.`);
      throw error;
    }
    const rows = await tx
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(inArray(users.email, people.map((p) => p.email)));
    const byEmail = new Map(rows.map((r) => [r.email, { id: r.id, email: r.email, name: r.name ?? r.email }]));
    const [repA, repB, manager] = people.map((p) => byEmail.get(p.email)!);

    const planned = Array.from({ length: RETURN_TO_RESULTS_TOTAL }, (_, i) => {
      const row = i + 1;
      return { row, name: `${prefix} Org ${String(row).padStart(2, "0")}`, status: scenarioStatus(row) };
    });
    const orgs = await tx
      .insert(organizations)
      .values(
        planned.map((p) => ({
          name: p.name,
          industry: "Nonprofit",
          mailingAddress: "1 TEST ST, TRENTON, NJ 08608",
          assignedRepId: repA.id,
        })),
      )
      .returning({ id: organizations.id, name: organizations.name });
    const orgByName = new Map(orgs.map((o) => [o.name, o.id]));
    const inserted = await insertLeads(
      tx,
      planned.map((p) => ({
        organizationId: orgByName.get(p.name)!,
        personName: `Contact ${String(p.row).padStart(2, "0")}`,
        contactRole: "Executive Director",
        // 555-01xx numbers are reserved for fiction.
        phone: `215555${String(100 + p.row).padStart(4, "0")}`,
        workingEmail: `contact${p.row}@example.org`,
        emailAllowed: "yes" as const,
        workTab: "Cold Call Sequence",
        status: p.status,
        nextStep: null,
        dueDate: null,
        assignedRepId: repA.id,
        ...leadSourceColumns("csv", "return-to-results.csv", null),
      })),
    ).returning({ id: leads.id, organizationId: leads.organizationId });
    const leadByOrg = new Map(inserted.map((l) => [l.organizationId, l.id]));
    await createPrimaryContactsInTx(tx, inserted.map((l) => l.id), null);
    await tx.insert(leadStatusHistory).values(
      planned.map((p) => ({
        leadId: leadByOrg.get(orgByName.get(p.name)!)!,
        kind: "status_change" as const,
        fromStatus: null,
        toStatus: p.status,
        source: "import" as const,
      })),
    );

    return {
      scenario: RETURN_TO_RESULTS_SCENARIO,
      token: clean,
      prefix,
      repA,
      repB,
      manager,
      leads: planned.map((p) => {
        const organizationId = orgByName.get(p.name)!;
        return { leadId: leadByOrg.get(organizationId)!, organizationId, name: p.name, status: p.status, row: p.row };
      }),
    };
  });
}
