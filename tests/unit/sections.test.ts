import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SECTIONS, getSection, isInSection } from "@/components/shell/sections";

describe("sidebar sections", () => {
  it("match the sections in docs/decisions.md, in order", () => {
    expect(SECTIONS.map((s) => s.label)).toEqual([
      "Today",
      "Overview",
      "Organizations",
      "Interested leads",
      "Calls",
      "Sales Analytics",
      "Sales Dialer",
      "Emails due",
      "Sales inbox",
      "Meetings",
      "Nurture",
      "Review",
      "Do Not Call",
      "Trash",
      "Forecast",
      "Settings",
    ]);
  });

  it("fall into four groups, each one unbroken run of the list", () => {
    const runs = SECTIONS.map((s) => s.group).filter((g, i, all) => i === 0 || g !== all[i - 1]);
    expect(runs).toEqual(["work", "outreach", "records", "planning"]);
  });

  it("each have a description and a page", () => {
    for (const section of SECTIONS) {
      expect(section.description.length, section.label).toBeGreaterThan(10);
      const page = path.join(process.cwd(), "src", "app", "(app)", section.slug, "page.tsx");
      expect(existsSync(page), `${page} exists`).toBe(true);
    }
  });

  it("know which pathnames belong to them", () => {
    const organizations = getSection("organizations");
    expect(isInSection("/organizations", organizations)).toBe(true);
    expect(isInSection("/organizations/123", organizations)).toBe(true);
    expect(isInSection("/organizationsx", organizations)).toBe(false);
    expect(isInSection("/today", organizations)).toBe(false);
  });
});
