import { existsSync } from "node:fs";
import path from "node:path";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { describe, expect, it } from "vitest";
import { SECTIONS, getSection, isBuilt, isInSection } from "@/components/shell/sections";

describe("sidebar sections", () => {
  it("match the sections in docs/decisions.md, in order, less Emails due (unit 5.1b)", () => {
    expect(SECTIONS.map((s) => s.label)).toEqual([
      "Today",
      "Overview",
      "Organizations",
      "Interested leads",
      "Calls",
      "Sales Analytics",
      "Sales Dialer",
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

  // Unit 2.18: the Sales Dialer page is built (no longer a placeholder).
  it("count the Sales Dialer as built", () => {
    expect(isBuilt(getSection("sales-dialer"))).toBe(true);
    expect(isBuilt(getSection("calls"))).toBe(true);
    expect(isBuilt(getSection("forecast"))).toBe(false);
  });

  // docs/done/emails-due-sidebar.md 1: no sidebar entry for Emails due; its
  // tab on the Sales inbox page (/sales-inbox?tab=due) is the way in.
  it("have no Emails due entry, and the Emails due tab counts as Sales inbox", () => {
    expect(SECTIONS.some((s) => s.label === "Emails due" || s.href === "/emails-due")).toBe(false);
    // The sidebar marks the section by pathname alone, so ?tab=due is Sales inbox, and only Sales inbox.
    const tabPath = new URL("/sales-inbox?tab=due", "http://localhost").pathname;
    expect(SECTIONS.filter((s) => isInSection(tabPath, s)).map((s) => s.slug)).toEqual(["sales-inbox"]);
  });

  it("keep /emails-due as a redirect to the Emails due tab, for saved links", async () => {
    const { default: EmailsDuePage } = await import("@/app/(app)/emails-due/page");
    let thrown: unknown;
    try {
      EmailsDuePage();
    } catch (error) {
      thrown = error;
    }
    // next/navigation's redirect() throws an error whose digest carries the
    // target; Next's own helpers read it back.
    if (!isRedirectError(thrown)) throw new Error(`expected a redirect, got ${String(thrown)}`);
    expect(getURLFromRedirectError(thrown)).toBe("/sales-inbox?tab=due");
  });
});
