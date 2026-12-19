import { describe, expect, it, vi } from "vitest";
import { csvCell, parseCsv, toCsv } from "@/lib/csv";
import {
  downloadLabel,
  EMPTY_QUERY,
  EXPORT_LIMIT,
  leadQueryToParams,
  matchesQuery,
  parseLeadQuery,
  phoneSearchDigits,
} from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { PIPELINE_ORDER, parseStatus, STATUS_META } from "@/lib/statuses";
import { LEAD_STATUSES } from "@/lib/status-values";
import {
  addDays,
  daysBetween,
  describeDue,
  easternDate,
  easternInstant,
  formatEasternCsv,
  formatEasternTime,
  startOfEasternDay,
} from "@/lib/time";
import { canAssignReps, canEditLead, canEditOrganization, canViewLead } from "@/server/lead-access";
import { eventForViewer, formatSse, InProcessTransport, type LeadChangeEvent, type WorkspaceEvent } from "@/server/events";
import { areTestRoutesEnabled } from "@/server/test-routes";
import { parseViews } from "@/components/leads/saved-views";

describe("saved views in storage", () => {
  it("reads a well-formed list and ignores anything else", () => {
    const view = { id: "a", name: "Overdue", params: "due=overdue" };
    expect(parseViews(JSON.stringify([view]))).toEqual([view]);
    expect(parseViews(JSON.stringify([view, { id: 1 }, null, "x"]))).toEqual([view]);
    expect(parseViews('{"id":"a"}')).toEqual([]);
    expect(parseViews("not json")).toEqual([]);
    expect(parseViews("null")).toEqual([]);
  });
});

describe("test-only routes (/api/test/*)", () => {
  it("are on only with E2E_TEST_ROUTES=1 outside production", () => {
    expect(areTestRoutesEnabled({ NODE_ENV: "development", E2E_TEST_ROUTES: "1" })).toBe(true);
    expect(areTestRoutesEnabled({ NODE_ENV: "development" })).toBe(false);
    expect(areTestRoutesEnabled({ NODE_ENV: "development", E2E_TEST_ROUTES: "true" })).toBe(false);
    expect(areTestRoutesEnabled({ NODE_ENV: "production", E2E_TEST_ROUTES: "1" })).toBe(false);
  });

  it("stay off in code built for production, whatever the runtime env says", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    try {
      const built = await import("@/server/test-routes");
      for (const runtimeNodeEnv of ["test", "development", "staging", undefined]) {
        expect(built.areTestRoutesEnabled({ NODE_ENV: runtimeNodeEnv, E2E_TEST_ROUTES: "1" })).toBe(false);
      }
      expect(built.testRouteNotFound().status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("Eastern time", () => {
  it("reads the Eastern date of an instant across midnight UTC", () => {
    expect(easternDate(new Date("2026-12-20T03:00:00Z"))).toBe("2026-12-19");
    expect(easternDate(new Date("2026-12-20T05:30:00Z"))).toBe("2026-12-20");
  });

  it("turns Eastern wall-clock times into instants in winter and summer", () => {
    expect(easternInstant("2026-12-19", 9, 30).toISOString()).toBe("2026-12-19T14:30:00.000Z");
    expect(easternInstant("2026-07-04", 9, 30).toISOString()).toBe("2026-07-04T13:30:00.000Z");
    expect(startOfEasternDay(new Date("2026-12-19T15:00:00Z")).toISOString()).toBe(
      "2026-12-19T05:00:00.000Z",
    );
  });

  it("handles the days the clocks change", () => {
    // 8 March 2026: clocks go forward at 2am; 10am is EDT.
    expect(easternInstant("2026-03-08", 10).toISOString()).toBe("2026-03-08T14:00:00.000Z");
    // 1 November 2026: clocks go back; 10am is EST.
    expect(easternInstant("2026-11-01", 10).toISOString()).toBe("2026-11-01T15:00:00.000Z");
  });

  it("formats and compares dates", () => {
    expect(formatEasternTime("2026-12-19T14:30:00Z")).toBe("9:30 AM");
    expect(formatEasternCsv(new Date("2026-12-19T19:05:00Z"))).toBe("2026-12-19 14:05");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2026-12-19", "2026-12-16")).toBe(-3);
    expect(describeDue("2026-12-19", "2026-12-19")).toBe("Today");
    expect(describeDue("2026-12-16", "2026-12-19")).toBe("3 days overdue");
    expect(describeDue("2026-12-20", "2026-12-19")).toBe("Tomorrow");
  });
});

describe("CSV", () => {
  it("quotes every cell and doubles quotes", () => {
    expect(toCsv(["A", "B"], [["x", 'say "hi"'], [null, 5]])).toBe('"A","B"\r\n"x","say ""hi"""\r\n"","5"\r\n');
  });

  it("neutralises spreadsheet formulas but leaves numbers alone", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("@SUM(A1)")).toBe('"\'@SUM(A1)"');
    expect(csvCell("-12")).toBe('"-12"');
    expect(csvCell("6095200900")).toBe('"6095200900"');
  });

  it("parses what it writes, including commas, quotes and newlines", () => {
    const csv = toCsv(["Name", "Notes"], [["A, Inc", 'line 1\nline "2"']]);
    expect(parseCsv(csv)).toEqual([
      ["Name", "Notes"],
      ["A, Inc", 'line 1\nline "2"'],
    ]);
  });
});

describe("statuses", () => {
  it("has a label for every status and puts every status on the board once", () => {
    for (const status of LEAD_STATUSES) expect(STATUS_META[status].label).toBeTruthy();
    expect([...PIPELINE_ORDER].sort()).toEqual([...LEAD_STATUSES].sort());
  });

  it("reads labels, ids and No call-back", () => {
    expect(parseStatus("Meeting booked")).toBe("meeting_booked");
    expect(parseStatus("requested_more_info")).toBe("requested_more_info");
    expect(parseStatus("No call-back")).toBe("do_not_call");
    expect(parseStatus("Contact review")).toBeNull();
  });
});

describe("list filters in the URL", () => {
  it("round-trips a query", () => {
    const query = {
      ...EMPTY_QUERY,
      q: "crescent",
      statuses: ["interested" as const, "meeting_booked" as const],
      workTabs: ["Review"],
      reps: ["unassigned"],
      due: "overdue" as const,
      sort: "organization" as const,
      dir: "desc" as const,
      page: 2,
    };
    expect(parseLeadQuery(leadQueryToParams(query))).toEqual(query);
  });

  it("searches phone numbers only for a term written like one, never for digits inside a name (unit 1.8)", () => {
    expect(phoneSearchDigits("609")).toBe("609");
    expect(phoneSearchDigits("(609) 520-0900")).toBe("6095200900");
    expect(phoneSearchDigits("+1 609.520.0900")).toBe("16095200900");
    expect(phoneSearchDigits("609/520")).toBe("609520");
    expect(phoneSearchDigits("60")).toBeNull();
    expect(phoneSearchDigits("Route 66 Diner 2")).toBeNull();
    expect(phoneSearchDigits("E2E Palette 00900 phone")).toBeNull();
    expect(phoneSearchDigits("101 INC")).toBeNull();

    const lead = { personName: null, workingEmail: null, workTab: null, status: "new" as const, assignedRepId: null, dueDate: null, doNotCall: false, importBatchId: null };
    const sample = { ...lead, organizationName: "101 INC", phone: "6095200900" };
    const named = { ...lead, organizationName: "E2E Palette 00900 phone", phone: "6095550100" };
    // A name with digits finds that name, not every lead whose phone has the digits.
    const byName = { ...EMPTY_QUERY, q: "E2E Palette 00900 phone" };
    expect(matchesQuery(named, byName, "2026-12-19")).toBe(true);
    expect(matchesQuery(sample, byName, "2026-12-19")).toBe(false);
    // A phone number still finds its lead, however it is written.
    expect(matchesQuery(sample, { ...EMPTY_QUERY, q: "(609) 520-0900" }, "2026-12-19")).toBe(true);
    expect(matchesQuery(sample, { ...EMPTY_QUERY, q: "520 0900" }, "2026-12-19")).toBe(true);
    expect(matchesQuery(named, { ...EMPTY_QUERY, q: "520 0900" }, "2026-12-19")).toBe(false);
  });

  it("keeps an import batch id, and drops a batch that isn't one", () => {
    const id = "0b0cf4e9-ca0b-4bcf-9a0e-0b0cf4e9ca0b";
    const query = { ...EMPTY_QUERY, batch: id };
    expect(parseLeadQuery(leadQueryToParams(query))).toEqual(query);
    expect(parseLeadQuery(new URLSearchParams("batch=19-dec")).batch).toBeNull();
    const lead = { organizationName: "A", personName: null, workingEmail: null, workTab: null, phone: null, status: "new" as const, assignedRepId: null, dueDate: null, doNotCall: false };
    expect(matchesQuery({ ...lead, importBatchId: id }, query, "2026-12-19")).toBe(true);
    expect(matchesQuery({ ...lead, importBatchId: null }, query, "2026-12-19")).toBe(false);
  });

  it("Overdue leaves out closed and do-not-call leads, even a do-not-call lead moved back to an open status", () => {
    const query = { ...EMPTY_QUERY, due: "overdue" as const };
    const lead = { organizationName: "A", personName: null, workingEmail: null, workTab: null, phone: null, assignedRepId: null, importBatchId: null, dueDate: "2026-12-01" };
    expect(matchesQuery({ ...lead, status: "voicemail", doNotCall: false }, query, "2026-12-19")).toBe(true);
    expect(matchesQuery({ ...lead, status: "voicemail", doNotCall: true }, query, "2026-12-19")).toBe(false);
    expect(matchesQuery({ ...lead, status: "not_interested", doNotCall: false }, query, "2026-12-19")).toBe(false);
    expect(matchesQuery({ ...lead, status: "do_not_call", doNotCall: true }, query, "2026-12-19")).toBe(false);
    expect(matchesQuery({ ...lead, status: "voicemail", doNotCall: false, dueDate: "2026-12-19" }, query, "2026-12-19")).toBe(false);
  });

  it("the Download CSV button says when the filter matches more rows than one download holds", () => {
    expect(EXPORT_LIMIT).toBe(10_000);
    expect(downloadLabel(0)).toBe("Download CSV");
    expect(downloadLabel(10_000)).toBe("Download CSV");
    expect(downloadLabel(12_345)).toBe("Download CSV (first 10,000 of 12,345 rows)");
    expect(downloadLabel(3, 2)).toBe("Download CSV (first 2 of 3 rows)");
  });

  it("drops anything it doesn't recognise", () => {
    const parsed = parseLeadQuery(
      new URLSearchParams("status=won,interested&rep=';drop table&due=someday&sort=x&page=-4"),
    );
    expect(parsed).toEqual({ ...EMPTY_QUERY, statuses: ["interested"] });
  });
});

describe("lead access rules", () => {
  const admin = { id: "a", role: "admin" as const };
  const rep = { id: "r", role: "rep" as const };
  it("admins see and change every lead and assign reps", () => {
    expect(canViewLead(admin, "someone")).toBe(true);
    expect(canEditLead(admin, "someone")).toBe(true);
    expect(canAssignReps(admin)).toBe(true);
  });
  it("reps see and change their own and unassigned leads only", () => {
    expect(canViewLead(rep, "r")).toBe(true);
    expect(canViewLead(rep, null)).toBe(true);
    expect(canViewLead(rep, "other")).toBe(false);
    expect(canEditLead(rep, "other")).toBe(false);
    expect(canAssignReps(rep)).toBe(false);
  });
  it("organization details: admins, and reps on their own and unassigned ones (unit 1.6), not another rep's", () => {
    expect(canEditOrganization(admin, null)).toBe(true);
    expect(canEditOrganization(admin, "someone")).toBe(true);
    expect(canEditOrganization(rep, "r")).toBe(true);
    expect(canEditOrganization(rep, null)).toBe(true);
    expect(canEditOrganization(rep, "other")).toBe(false);
  });
});

describe("event bus", () => {
  const event = {
    type: "lead.changed",
    id: "e1",
    lead: { id: "l1", assignedRepId: null } as LeadSummary,
    change: {} as LeadChangeEvent["change"],
    previousAssignedRepId: null,
  } satisfies WorkspaceEvent;

  it("delivers to every subscriber until they unsubscribe", () => {
    const bus = new InProcessTransport();
    const a = vi.fn();
    const b = vi.fn();
    const stopA = bus.subscribe(a);
    bus.subscribe(b);
    bus.publish(event);
    stopA();
    bus.publish(event);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    expect(bus.size).toBe(1);
  });

  it("keeps delivering when one subscriber throws", () => {
    const bus = new InProcessTransport();
    const ok = vi.fn();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    bus.subscribe(() => {
      throw new Error("broken stream");
    });
    bus.subscribe(ok);
    bus.publish(event);
    expect(ok).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  it("an import tells each person which of its reassigned leads to hide", () => {
    const imported = {
      type: "leads.imported",
      id: "e3",
      batchId: "b1",
      reassigned: [
        { leadId: "l1", assignedRepId: "sehar", previousAssignedRepId: null },
        { leadId: "l2", assignedRepId: "eman", previousAssignedRepId: null },
      ],
    } satisfies WorkspaceEvent;
    expect(eventForViewer(imported, { id: "sehar", role: "rep" })).toEqual({
      type: "leads.imported",
      id: "e3",
      batchId: "b1",
      hiddenLeadIds: ["l2"],
    });
    expect(eventForViewer(imported, { id: "other", role: "rep" })).toMatchObject({ hiddenLeadIds: ["l1", "l2"] });
    expect(eventForViewer(imported, { id: "admin", role: "admin" })).toMatchObject({ hiddenLeadIds: [] });
  });

  it("formats a server-sent event", () => {
    const text = formatSse({ type: "lead.hidden", id: "e2", leadId: "l1" });
    expect(text).toBe('id: e2\nevent: lead.hidden\ndata: {"type":"lead.hidden","id":"e2","leadId":"l1"}\n\n');
  });
});
