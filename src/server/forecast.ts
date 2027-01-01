import { and, count, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leadStatusHistory, leads, organizations, users } from "@/db/schema";
import { forecastValue, WON_STATUSES } from "@/lib/deal";
import {
  addOpen,
  addWon,
  emptyCell,
  FORECAST_LIST_LIMIT,
  forecastMonths,
  hasWonStatus,
  isOpenInForecast,
  monthOf,
  type ForecastCell,
  type ForecastLead,
  type ForecastLeadList,
  type ForecastMonth,
  type ForecastParams,
  type ForecastPerson,
  type ForecastRow,
  type ForecastScope,
  type ForecastView,
} from "@/lib/forecast";
import type { LeadStatus } from "@/lib/status-values";
import { addDays, easternDate, easternInstant } from "@/lib/time";
import { requireUser, type CurrentUser } from "./auth";
import { loadStatusProbabilities } from "./deal";
import { displayName } from "./lead-summary";
import { openInForecastWhere, type Tx } from "./leads";

/**
 * Forecast (unit 4.4; done rules docs/done/reporting.md 4, 6, 10 and 17).
 * The definitions are in src/lib/forecast.ts; every lead's numbers come from
 * `forecastValue` (src/lib/deal.ts) with the probabilities as Settings has
 * them now (`loadStatusProbabilities`), so the forecast agrees with the
 * record's Deal block.
 *
 * Reads only (rule 17): one read-only transaction, nothing inserted, updated
 * or deleted.
 *
 * Who sees whom (rule 4, as Sales Analytics does it): admins get every
 * person's row, the unassigned leads' row and the team; `?rep=` narrows the
 * month cards and lists to one person. A rep gets only their own numbers and
 * lists, and the team's totals as bare numbers: the view carries no other
 * person's name, id or numbers, and no other person's leads. A person's
 * numbers are the leads assigned to them now.
 *
 * The admin table lists every approved rep, and anyone else (admins, pending
 * or disabled accounts) only when they own a lead counted in one of the three
 * months. Team adds up every lead (so it equals the sum of the rows, the
 * Unassigned row included).
 */

interface ValueLead {
  leadId: string;
  organizationId: string;
  organizationName: string;
  status: LeadStatus;
  value: number;
  probability: number;
  weighted: number;
  open: boolean;
  expectedCloseDate: string | null;
  repId: string | null;
}

interface PersonRecord {
  id: string;
  name: string;
  role: "admin" | "rep";
  status: "pending" | "approved" | "disabled";
}

const UNASSIGNED = "unassigned";

/** Everything the page and the CSV read, for the whole team, in one read-only snapshot. */
async function loadSnapshot(tx: Tx, months: readonly ForecastMonth[]) {
  const probabilities = await loadStatusProbabilities(tx);
  const notDeleted = and(isNull(leads.deletedAt), isNull(organizations.deletedAt));

  const [people, valueRows, noValueRows] = await Promise.all([
    tx.select({ id: users.id, name: users.name, email: users.email, role: users.role, status: users.status }).from(users),
    // Every lead with a value, not in Trash: the open ones feed the months and Undated.
    tx
      .select({
        leadId: leads.id,
        organizationId: leads.organizationId,
        organizationName: organizations.name,
        status: leads.status,
        dealValueCents: leads.dealValueCents,
        doNotCall: leads.doNotCall,
        expectedCloseDate: leads.expectedCloseDate,
        repId: leads.assignedRepId,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(notDeleted, isNotNull(leads.dealValueCents))),
    // Open leads without a value: in no number, counted for the footnote.
    tx
      .select({ repId: leads.assignedRepId, n: count() })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(and(notDeleted, isNull(leads.dealValueCents), openInForecastWhere()))
      .groupBy(leads.assignedRepId),
  ]);

  const valueLeads: ValueLead[] = valueRows.map((row) => {
    const fv = forecastValue({ status: row.status, dealValueCents: row.dealValueCents, doNotCall: row.doNotCall, deletedAt: null }, probabilities);
    return {
      leadId: row.leadId,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      status: row.status,
      value: fv.value ?? 0,
      probability: fv.probability,
      weighted: fv.weighted ?? 0,
      open: isOpenInForecast({ status: row.status, doNotCall: row.doNotCall, deletedAt: null }),
      expectedCloseDate: row.expectedCloseDate ?? null,
      repId: row.repId,
    };
  });

  // Won so far: leads moved to a Won status during this (Eastern) month and still Won, with a value.
  // Only this month can have any (the other two are still to come), and none while there is no Won status.
  const current = months.find((m) => !m.future);
  const wonIds = new Set<string>();
  if (hasWonStatus() && current) {
    const wonStatuses = [...WON_STATUSES];
    const start = easternInstant(current.from);
    const end = easternInstant(addDays(current.to, 1));
    const rows = await tx
      .selectDistinct({ leadId: leadStatusHistory.leadId })
      .from(leadStatusHistory)
      .where(
        and(
          eq(leadStatusHistory.kind, "status_change"),
          inArray(leadStatusHistory.toStatus, wonStatuses),
          sql`${leadStatusHistory.fromStatus} is distinct from ${leadStatusHistory.toStatus}`,
          sql`${leadStatusHistory.createdAt} >= ${start.toISOString()}::timestamptz`,
          sql`${leadStatusHistory.createdAt} < ${end.toISOString()}::timestamptz`,
        ),
      );
    for (const row of rows) wonIds.add(row.leadId);
  }
  const wonLeads = valueLeads.filter((l) => wonIds.has(l.leadId) && WON_STATUSES.has(l.status));

  const noValue = new Map<string, number>();
  for (const row of noValueRows) noValue.set(row.repId ?? UNASSIGNED, Number(row.n));

  const personRecords: PersonRecord[] = people.map((p) => ({ id: p.id, name: displayName(p) ?? p.email, role: p.role, status: p.status }));
  return { valueLeads, wonLeads, noValue, people: personRecords };
}

type Snapshot = Awaited<ReturnType<typeof loadSnapshot>>;

/** The three months' cells for the leads `owned` picks (a rep id, "unassigned", or everyone). */
function cellsFor(snapshot: Snapshot, months: readonly ForecastMonth[], owned: (l: ValueLead) => boolean): ForecastCell[] {
  const cells = months.map(emptyCell);
  const index = new Map(months.map((m, i) => [m.key, i]));
  for (const lead of snapshot.valueLeads) {
    if (!lead.open || !owned(lead)) continue;
    const i = index.get(monthOf(lead.expectedCloseDate) ?? "");
    if (i !== undefined) addOpen(cells[i], lead.value, lead.weighted);
  }
  const current = months.findIndex((m) => !m.future);
  if (current >= 0) for (const lead of snapshot.wonLeads) if (owned(lead)) addWon(cells[current], lead.value);
  return cells;
}

const ownedBy = (id: string) => (l: ValueLead) => (id === UNASSIGNED ? l.repId === null : l.repId === id);
const everyone = () => true;

const hasNumbers = (cells: readonly ForecastCell[]) => cells.some((c) => c.openCount > 0 || c.wonCount > 0);

function toPerson(record: PersonRecord): ForecastPerson {
  return { id: record.id, name: record.name, role: record.role, accountNote: record.status === "approved" ? null : record.status };
}

const UNASSIGNED_PERSON: ForecastPerson = { id: UNASSIGNED, name: "Unassigned", role: null, accountNote: null };

/** The admin table: approved reps by name, then anyone else with numbers (admins, then other accounts), Unassigned, Team. */
function buildTable(snapshot: Snapshot, months: readonly ForecastMonth[], team: ForecastCell[]): ForecastRow[] {
  const byName = (a: PersonRecord, b: PersonRecord) => a.name.localeCompare(b.name, "en-US", { sensitivity: "base" });
  const rank = (p: PersonRecord) => (p.status !== "approved" ? 2 : p.role === "rep" ? 0 : 1);
  const rows: ForecastRow[] = [];
  for (const record of [...snapshot.people].sort((a, b) => rank(a) - rank(b) || byName(a, b))) {
    const cells = cellsFor(snapshot, months, ownedBy(record.id));
    if ((record.status === "approved" && record.role === "rep") || hasNumbers(cells)) {
      rows.push({ kind: "person", person: toPerson(record), cells });
    }
  }
  const unassigned = cellsFor(snapshot, months, ownedBy(UNASSIGNED));
  if (hasNumbers(unassigned)) rows.push({ kind: "person", person: UNASSIGNED_PERSON, cells: unassigned });
  rows.push({ kind: "team", person: null, cells: team });
  return rows;
}

function toListLead(lead: ValueLead, repName: (id: string | null) => string | null): ForecastLead {
  return {
    leadId: lead.leadId,
    organizationId: lead.organizationId,
    organizationName: lead.organizationName,
    repName: repName(lead.repId),
    status: lead.status,
    value: lead.value,
    probability: lead.probability,
    weighted: lead.weighted,
    expectedCloseDate: lead.expectedCloseDate,
  };
}

function listOf(found: ValueLead[], order: (a: ValueLead, b: ValueLead) => number, repName: (id: string | null) => string | null): ForecastLeadList {
  const sorted = [...found].sort((a, b) => order(a, b) || a.organizationName.localeCompare(b.organizationName, "en-US", { sensitivity: "base" }));
  return { total: found.length, leads: sorted.slice(0, FORECAST_LIST_LIMIT).map((l) => toListLead(l, repName)) };
}

const byWeighted = (a: ValueLead, b: ValueLead) => b.weighted - a.weighted || b.value - a.value;
const byValue = (a: ValueLead, b: ValueLead) => b.value - a.value;

/**
 * The forecast for `user` (see the file comment for who sees whom).
 * `params.rep` is read for admins only; `params.month` lists that month's
 * leads when it is one of the three.
 */
export async function loadForecast(db: Database, user: CurrentUser, params: ForecastParams, now: Date = new Date()): Promise<ForecastView> {
  const today = easternDate(now);
  const months = forecastMonths(today);
  const snapshot = await db.transaction((tx) => loadSnapshot(tx, months), { isolationLevel: "repeatable read", accessMode: "read only" });
  const admin = user.role === "admin";
  const byId = new Map(snapshot.people.map((p) => [p.id, p]));

  let scope: ForecastScope;
  let notice: string | null = null;
  if (admin) {
    if (params.rep === UNASSIGNED) scope = { kind: "person", person: UNASSIGNED_PERSON };
    else if (params.rep && byId.has(params.rep)) scope = { kind: "person", person: toPerson(byId.get(params.rep)!) };
    else {
      scope = { kind: "team" };
      if (params.rep) notice = "No one with that link is on the forecast, so the whole team is shown.";
    }
  } else {
    const self = byId.get(user.id);
    scope = { kind: "person", person: self ? toPerson(self) : { id: user.id, name: displayName(user) ?? user.email, role: user.role, accountNote: null } };
    if (params.rep && params.rep !== user.id) notice = "You see your own forecast and the team's totals only.";
  }

  const inScope = scope.kind === "team" ? everyone : ownedBy(scope.person.id);
  const team = cellsFor(snapshot, months, everyone);
  const cards = scope.kind === "team" ? team : cellsFor(snapshot, months, inScope);
  // A rep's lists only ever hold their own leads, so the only name in them is their own.
  const repName = (id: string | null) => (id ? (byId.get(id)?.name ?? null) : null);

  const openMonth = months.find((m) => m.key === params.month) ?? null;
  const scoped = snapshot.valueLeads.filter((l) => l.open && inScope(l));
  let monthLeads: ForecastLeadList | null = null;
  let wonLeads: ForecastLeadList | null = null;
  if (openMonth) {
    monthLeads = listOf(
      scoped.filter((l) => monthOf(l.expectedCloseDate) === openMonth.key),
      byWeighted,
      repName,
    );
    if (!openMonth.future && hasWonStatus()) wonLeads = listOf(snapshot.wonLeads.filter(inScope), byValue, repName);
  }

  const undatedLeads = scoped.filter((l) => !l.expectedCloseDate);
  const first = months[0];
  const last = months[months.length - 1];
  const outside = (pick: (date: string) => boolean) => {
    const found = scoped.filter((l) => l.expectedCloseDate && pick(l.expectedCloseDate));
    return { count: found.length, value: found.reduce((sum, l) => sum + l.value, 0) };
  };
  const noValueCount =
    scope.kind === "team" ? [...snapshot.noValue.values()].reduce((a, b) => a + b, 0) : (snapshot.noValue.get(scope.person.id) ?? 0);

  return {
    viewerRole: user.role,
    viewerId: user.id,
    today,
    months,
    scope,
    notice,
    cards,
    team,
    table: admin ? buildTable(snapshot, months, team) : null,
    openMonth,
    monthLeads,
    wonLeads,
    undated: { ...listOf(undatedLeads, byValue, repName), value: undatedLeads.reduce((sum, l) => sum + l.value, 0) },
    noValueCount,
    before: outside((d) => d < first.from),
    after: outside((d) => d > last.to),
    wonAvailable: hasWonStatus(),
  };
}

/** `loadForecast` for the signed-in person. */
export async function getForecast(params: ForecastParams): Promise<ForecastView> {
  const user = await requireUser();
  return loadForecast(await getDb(), user, params);
}

/**
 * The CSV's rows for the signed-in person (GET /api/forecast/export): the
 * admin table (every listed person, Unassigned, Team), or a rep's own row and
 * Team. Reads only.
 */
export async function getForecastRows(): Promise<{ months: ForecastMonth[]; rows: ForecastRow[] }> {
  const user = await requireUser();
  const view = await loadForecast(await getDb(), user, { rep: null, month: null });
  if (view.table) return { months: view.months, rows: view.table };
  const self = view.scope.kind === "person" ? view.scope.person : null;
  return {
    months: view.months,
    rows: [
      { kind: "person", person: self, cells: view.cards },
      { kind: "team", person: null, cells: view.team },
    ],
  };
}
