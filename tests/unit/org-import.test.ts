import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ORGANIZATION_CSV_COLUMNS, toCsv } from "@/lib/csv";
import {
  cleanCell,
  decodeCsv,
  domainKey,
  firstNameOf,
  mapHeaders,
  matchRep,
  meansDoNotCall,
  parseCsvDate,
  parseEasternDateTime,
  parseOrganizationsCsv,
  parseRevenue,
} from "@/lib/org-import";

/**
 * The CSV import's pure part (src/lib/org-import.ts): header mapping, reading
 * rows, do-not-call from the file, rep matching. The database side is in
 * imports.test.ts.
 */

const SAMPLE = readFileSync(path.join(process.cwd(), "docs", "samples", "organizations.csv"), "utf8");

function csvWith(header: string[], rows: string[][]): string {
  return toCsv(header, rows);
}

function row(values: Partial<Record<(typeof ORGANIZATION_CSV_COLUMNS)[number], string>>): string[] {
  return ORGANIZATION_CSV_COLUMNS.map((c) => values[c] ?? "");
}

describe("header mapping", () => {
  it("matches every column of the sample by name", () => {
    const { mapping, blocked } = parseOrganizationsCsv(SAMPLE);
    expect(blocked).toBeNull();
    expect(mapping.matched.map((m) => m.column)).toEqual([...ORGANIZATION_CSV_COLUMNS]);
    expect(mapping.missingRequired).toEqual([]);
    expect(mapping.missingOptional).toEqual([]);
    expect(mapping.ignored).toEqual([]);
  });

  it("ignores case, spaces and punctuation, and the column order", () => {
    const mapping = mapHeaders(["  PHONE ", "organization", "email allowed", "Agreed Time ET", "mission/programs", "ein"]);
    expect(Object.fromEntries(mapping.matched.map((m) => [m.column, m.header]))).toEqual({
      Phone: "PHONE",
      Organization: "organization",
      "Email allowed?": "email allowed",
      "Agreed time (ET)": "Agreed Time ET",
      "Mission / programs": "mission/programs",
      EIN: "ein",
    });
    expect(mapping.index.Phone).toBe(0);
    expect(mapping.index.Organization).toBe(1);
  });

  it("reads a header with a byte-order mark", () => {
    const { mapping } = parseOrganizationsCsv(`\uFEFF"Organization","Phone"\r\n"A","6095550100"\r\n`);
    expect(mapping.missingRequired).toEqual([]);
  });

  it("blocks the import when Organization is missing, and lists the optional columns that are missing", () => {
    const parsed = parseOrganizationsCsv(csvWith(["Name of group", "Phone"], [["Acme", "6095550100"]]));
    expect(parsed.mapping.missingRequired).toEqual(["Organization"]);
    expect(parsed.blocked).toMatch(/no "Organization" column/);
    expect(parsed.mapping.missingOptional).toContain("EIN");
    expect(parsed.mapping.missingOptional).not.toContain("Phone");
  });

  it("is fine with only the Organization column", () => {
    const parsed = parseOrganizationsCsv(csvWith(["Organization"], [["Acme Plumbing"]]));
    expect(parsed.blocked).toBeNull();
    expect(parsed.mapping.missingOptional).toHaveLength(23);
    expect(parsed.rows[0].errors).toEqual([]);
    expect(parsed.rows[0].organization.name).toBe("Acme Plumbing");
  });

  it("ignores and lists unknown columns, and a repeated column", () => {
    const parsed = parseOrganizationsCsv(
      csvWith(["Organization", "Favourite colour", "Phone", "phone", ""], [["Acme", "blue", "6095550100", "999", ""]]),
    );
    expect(parsed.mapping.ignored).toEqual(["Favourite colour", "phone"]);
    expect(parsed.rows[0].lead.phone).toBe("6095550100");
  });

  it("blocks an empty file and a header with no rows", () => {
    expect(parseOrganizationsCsv("").blocked).toMatch(/empty/);
    expect(parseOrganizationsCsv('"Organization","Phone"\r\n').blocked).toMatch(/no rows/);
  });

  it("skips rows with nothing in them", () => {
    const parsed = parseOrganizationsCsv('"Organization","Phone"\r\n"A",""\r\n,\r\n"",""\r\n"B",""\r\n');
    expect(parsed.rows.map((r) => [r.line, r.organization.name])).toEqual([
      [2, "A"],
      [5, "B"],
    ]);
  });

  it("blocks a file with a quotation mark that is never closed, instead of reading the rest as one cell", () => {
    const parsed = parseOrganizationsCsv('"Organization","Phone"\r\n"Acme,"6095550100"\r\n"Beta","6095550101"\r\n');
    expect(parsed.blocked).toMatch(/quotation mark/);
    expect(parsed.rows).toEqual([]);
  });

  it("drops NUL characters, which the database can't store", () => {
    const parsed = parseOrganizationsCsv('"Organization","Phone"\r\n"Ac\u0000me","6095550100"\r\n');
    expect(parsed.blocked).toBeNull();
    expect(parsed.rows[0].organization.name).toBe("Acme");
  });
});

describe("reading the file's bytes", () => {
  it("reads UTF-8, with or without a byte order mark", () => {
    const text = "Organization\r\nCafé Ñandú\r\n";
    expect(decodeCsv(new TextEncoder().encode(text))).toBe(text);
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
    expect(parseOrganizationsCsv(decodeCsv(withBom)).rows[0].organization.name).toBe("Café Ñandú");
  });

  it("falls back to Windows-1252 (an Excel 'CSV' save) when the bytes aren't UTF-8", () => {
    // "Café – Ñ" in Windows-1252: é = 0xE9, en dash = 0x96, Ñ = 0xD1.
    const bytes = new Uint8Array([...new TextEncoder().encode("Organization\r\nCaf"), 0xe9, 0x20, 0x96, 0x20, 0xd1, 0x0d, 0x0a]);
    expect(parseOrganizationsCsv(decodeCsv(bytes)).rows[0].organization.name).toBe("Café – Ñ");
  });
});

describe("the six sample rows", () => {
  const { rows } = parseOrganizationsCsv(SAMPLE);

  it("reads all six without errors", () => {
    expect(rows).toHaveLength(6);
    expect(rows.flatMap((r) => r.errors)).toEqual([]);
    expect(rows.map((r) => r.line)).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it("keeps the organization fields, with EINs as nine digits", () => {
    expect(rows[0].organization).toEqual({
      name: "101 INC",
      ein: "237057664",
      website: "https://www.fund101.org/",
      domain: "fund101.org",
      mailingAddress: "151 MOORE ST, PRINCETON, NJ 08540-3312",
      focusArea: "B82Z",
      mission: "TO AWARD SCHOLARSHIPS TO GRADUATES OF PRINCETON REGIONAL HIGH SCHOOL FOR COLLEGE OR ADVANCED TRAINING.",
      reportedRevenueUsd: 382497,
      taxPeriod: "2025-06",
      researchNotes: expect.stringContaining("Data247 connected filing phone 6095200900"),
      researchSource: "https://projects.propublica.org/nonprofits/organizations/237057664",
    });
    expect(rows[1].organization.reportedRevenueUsd).toBe(0);
    expect(rows[1].organization.website).toBeNull();
  });

  it("normalises phones, and a blank phone is null", () => {
    expect(rows.map((r) => r.lead.phone)).toEqual([
      "6095200900",
      null,
      "6092406273",
      "9178069087",
      "7329219368",
      "7322644111",
    ]);
    expect(rows.every((r) => r.invalidPhone === null)).toBe(true);
  });

  it("keeps the file's Status, Work tab and Next step; nobody in the sample is do-not-call", () => {
    expect(rows.map((r) => [r.lead.importedStatus, r.lead.workTab, r.lead.nextStep])).toEqual([
      ["Contact review", "Review", "Verify contact / resolve dialer issue"],
      ["Available", "Available", "Review filing phone before calling"],
      ["Cold calls", "Cold Call Sequence", "Cold call 2"],
      ["Cold calls", "Cold Call Sequence", "Cold call 2"],
      ["Conversation review", "Review", "Record what happened on the connected call"],
      ["Cold calls", "Cold Call Sequence", "Cold call 2"],
    ]);
    expect(rows.some((r) => r.lead.doNotCall)).toBe(false);
  });

  it("reads dates, the rep's first name, the contact and Email allowed", () => {
    expect(rows.map((r) => r.lead.dueDate)).toEqual(["2026-12-03", null, "2026-12-04", "2026-12-03", "2026-12-03", "2026-12-04"]);
    expect(rows.map((r) => r.repName)).toEqual(["Sehar", "Eman", "Sehar", "Eman", "Sehar", "Sehar"]);
    expect(rows[3].lead).toMatchObject({ personName: "RIFAT HARB", contactRole: "PRESIDENT", emailAllowed: "unknown" });
    expect(rows.every((r) => r.lead.agreedTime === null)).toBe(true);
  });
});

describe("reading cells", () => {
  it("dates: YYYY-MM-DD, or M/D/YYYY from a spreadsheet; anything else is unreadable", () => {
    expect(parseCsvDate("2026-12-03")).toBe("2026-12-03");
    expect(parseCsvDate("12/3/2026")).toBe("2026-12-03");
    expect(parseCsvDate("")).toBeNull();
    expect(parseCsvDate("2026-02-30")).toBeUndefined();
    expect(parseCsvDate("next week")).toBeUndefined();
    expect(parseCsvDate("2026-13-01")).toBeUndefined();
  });

  it("agreed time is US Eastern wall-clock time, summer and winter", () => {
    // 19 Dec: Eastern is UTC-5.
    expect(parseEasternDateTime("2026-12-19 14:30")?.toISOString()).toBe("2026-12-19T19:30:00.000Z");
    expect(parseEasternDateTime("2026-12-19T09:05:00")?.toISOString()).toBe("2026-12-19T14:05:00.000Z");
    expect(parseEasternDateTime("12/19/2026 2:30 PM")?.toISOString()).toBe("2026-12-19T19:30:00.000Z");
    expect(parseEasternDateTime("2026-12-19 12:15 am")?.toISOString()).toBe("2026-12-19T05:15:00.000Z");
    // 1 July: Eastern is UTC-4.
    expect(parseEasternDateTime("2026-07-01 10:00")?.toISOString()).toBe("2026-07-01T14:00:00.000Z");
    expect(parseEasternDateTime("")).toBeNull();
    expect(parseEasternDateTime("2026-12-19")).toBeUndefined();
    expect(parseEasternDateTime("2026-12-19 25:00")).toBeUndefined();
    expect(parseEasternDateTime("tomorrow 3pm")).toBeUndefined();
  });

  it("revenue: digits, with or without $ and commas", () => {
    expect(parseRevenue("382497")).toBe(382497);
    expect(parseRevenue("$1,250,000")).toBe(1250000);
    expect(parseRevenue("")).toBeNull();
    expect(parseRevenue("about 2m")).toBeUndefined();
  });

  it("undoes Download CSV's formula protection", () => {
    expect(cleanCell("'=SUM(A1)")).toBe("=SUM(A1)");
    expect(cleanCell("'-call back")).toBe("-call back");
    expect(cleanCell("'quoted'")).toBe("'quoted'");
    expect(cleanCell("  padded  ")).toBe("padded");
  });

  it("compares domains without scheme, www or path", () => {
    expect(domainKey("https://www.Fund101.org/about")).toBe("fund101.org");
    expect(domainKey("fund101.org")).toBe("fund101.org");
    expect(domainKey("")).toBeNull();
  });

  it("rows with an unreadable date or agreed time, or no name, are invalid", () => {
    const parsed = parseOrganizationsCsv(
      csvWith(
        [...ORGANIZATION_CSV_COLUMNS],
        [
          row({ Organization: "", Phone: "6095550100" }),
          row({ Organization: "Bad due", "Due date": "soon" }),
          row({ Organization: "Bad agreed", "Agreed time (ET)": "2pm-ish" }),
          row({ Organization: "Fine", "Due date": "2026-12-20", "Agreed time (ET)": "2026-12-20 10:00" }),
        ],
      ),
    );
    expect(parsed.rows.map((r) => r.errors.map((e) => e.code))).toEqual([
      ["missing_name"],
      ["bad_due_date"],
      ["bad_agreed_time"],
      [],
    ]);
    expect(parsed.rows[1].errors[0].message).toBe('Due date "soon" isn\'t a date (use YYYY-MM-DD)');
  });

  it("a revenue that can't be read leaves revenue empty and still imports the row (user decision)", () => {
    const parsed = parseOrganizationsCsv(
      csvWith(
        [...ORGANIZATION_CSV_COLUMNS],
        [
          row({ Organization: "Vague revenue", "Reported revenue (USD)": "about 2M", "Tax period": "2025-06" }),
          row({ Organization: "Both bad", "Reported revenue (USD)": "lots", "Due date": "soon" }),
        ],
      ),
    );
    expect(parsed.rows[0].errors).toEqual([]);
    expect(parsed.rows[0].organization).toMatchObject({ name: "Vague revenue", reportedRevenueUsd: null, taxPeriod: "2025-06" });
    // Other reasons still skip a row; the revenue isn't one of them.
    expect(parsed.rows[1].errors.map((e) => e.code)).toEqual(["bad_due_date"]);
  });

  it("an EIN is optional; an odd phone is kept aside for review", () => {
    const parsed = parseOrganizationsCsv(
      csvWith(["Organization", "EIN", "Phone"], [["Garden State Plumbing", "", "555-0100"], ["X", "23-7057664", "(609) 520-0900"]]),
    );
    expect(parsed.rows[0].organization.ein).toBeNull();
    expect(parsed.rows[0].lead.phone).toBeNull();
    expect(parsed.rows[0].invalidPhone).toBe("555-0100");
    expect(parsed.rows[1].organization.ein).toBe("237057664");
    expect(parsed.rows[1].lead.phone).toBe("6095200900");
  });
});

describe("do not call from the file (done rules 2 and 5)", () => {
  it("Status 'Do not call' and 'No call-back' set the flag; other statuses don't", () => {
    for (const text of ["Do not call", "do not call", "No call-back", "No callback", "DNC", "do_not_call"]) {
      expect(meansDoNotCall(text), text).toBe(true);
    }
    for (const text of ["", "Cold calls", "Not interested", "Call back later", "New", "Did not call yet", "Called"]) {
      expect(meansDoNotCall(text), text).toBe(false);
    }
  });

  it("finds do not call inside longer notes, erring on the side of caution", () => {
    for (const text of ["Do Not Call - requested", "DNC (asked twice)", "Asked: don't call again", "no call-back please", "Owner said DO NOT CALL."]) {
      expect(meansDoNotCall(text), text).toBe(true);
    }
  });

  it("a row whose Status or Work tab says so is do-not-call, and keeps the file's Status", () => {
    const parsed = parseOrganizationsCsv(
      csvWith(
        ["Organization", "Status", "Work tab"],
        [
          ["A", "Do not call", ""],
          ["B", "No call-back", "Cold Call Sequence"],
          ["C", "Cold calls", "Do Not Call"],
          ["D", "Interested", "Warm leads"],
        ],
      ),
    );
    expect(parsed.rows.map((r) => [r.lead.doNotCall, r.lead.importedStatus])).toEqual([
      [true, "Do not call"],
      [true, "No call-back"],
      [true, "Cold calls"],
      [false, "Interested"],
    ]);
  });
});

describe("matching the Assigned rep to a user by first name", () => {
  const team = [
    { id: "1", name: "Sehar Malik", email: "sehar@properlypr.com" },
    { id: "2", name: "Eman", email: "eman@properlypr.com" },
    { id: "3", name: "Sam Lee", email: "sam.lee@properlypr.com" },
    { id: "4", name: "Sam Ortiz", email: "sortiz@properlypr.com" },
    { id: "5", name: null, email: "nadia.k@properlypr.com" },
  ];

  it("matches exactly and ignoring case", () => {
    expect(matchRep("Sehar", team)).toEqual({ kind: "matched", user: team[0] });
    expect(matchRep("  eMaN ", team)).toEqual({ kind: "matched", user: team[1] });
  });

  it("uses the address when a user has no name", () => {
    expect(firstNameOf(team[4])).toBe("nadia");
    expect(matchRep("Nadia", team)).toEqual({ kind: "matched", user: team[4] });
    // Download CSV writes "nadia.k" for her, so that matches too.
    expect(matchRep("Nadia.K", team)).toEqual({ kind: "matched", user: team[4] });
    // Not for someone who has a name: "sam.lee" is still nobody's first name.
    expect(matchRep("sam.lee", team)).toEqual({ kind: "unmatched", candidates: 0 });
  });

  it("no match, or two people with that first name, is unmatched", () => {
    expect(matchRep("Sahar", team)).toEqual({ kind: "unmatched", candidates: 0 });
    expect(matchRep("Sam", team)).toEqual({ kind: "unmatched", candidates: 2 });
  });

  it("a blank rep is simply unassigned", () => {
    expect(matchRep("", team)).toEqual({ kind: "none" });
  });
});
