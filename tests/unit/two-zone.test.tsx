import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LeadClocks, TwoZoneTime } from "@/components/time/two-zone";
import { leadZone } from "@/lib/lead-zone";

/**
 * The shared two-zone display (unit 3.0) as the server renders it, which is
 * also what React renders while hydrating (useSyncExternalStore's server
 * snapshot). The viewer's zone and "now" exist only in the browser, so this
 * first render must not depend on them: no viewer's time, placeholders for
 * the clocks, and the lead's half (a fixed zone and a stored instant) in full.
 * The browser half is covered end to end (tests/e2e/lead-time.spec.ts).
 */

const texas = { mailingAddress: "1 Main St, Houston, TX 77002", phone: "7135550100" };
const unknown = { mailingAddress: null, phone: "8005550100" };

/** The visible text: without the aria-hidden stand-in for the viewer's half. */
function text(html: string): string {
  return html
    .replace(/<span aria-hidden="true"[^>]*>[^<]*<\/span>/g, "")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'");
}

describe("LeadClocks on the server", () => {
  it("names the lead's zone and place, with placeholders for both clocks", () => {
    const html = renderToString(<LeadClocks lead={texas} />);
    expect(html).toContain('data-clock="lead"');
    expect(html).toContain('data-zone="America/Chicago"');
    expect(text(html)).toContain("Lead's time --:-- CT");
    expect(text(html)).toContain("Houston, TX");
    expect(text(html)).toContain("Your time --:--");
    // Nothing that depends on the browser: no viewer's zone or time.
    expect(html).toContain('data-clock="viewer" data-zone=""');
    expect(text(html)).not.toMatch(/\d{1,2}:\d{2} [AP]M/);
  });

  it("says the lead's time is unknown and still has the viewer's clock", () => {
    const html = renderToString(<LeadClocks lead={unknown} />);
    expect(text(html)).toContain("Lead's time unknown");
    expect(html).toContain('data-zone="unknown"');
    expect(text(html)).toContain("Your time --:--");
  });
});

describe("TwoZoneTime on the server", () => {
  const agreed = "2026-12-22T19:30:00.000Z"; // 2:30 PM Eastern

  it("shows the lead's half in the lead's zone, and no viewer's half yet", () => {
    const html = renderToString(<TwoZoneTime instant={agreed} zone={leadZone(texas)} variant="row" withDate />);
    expect(text(html)).toContain("Dec 22, 1:30 PM CT lead's time");
    expect(html).not.toContain('data-zone-time="viewer"');
    expect(html).not.toContain("title=");
  });

  it("falls back to Eastern, said as such, when the lead's zone is unknown", () => {
    const html = renderToString(<TwoZoneTime instant={agreed} zone={leadZone(unknown)} variant="row" withDate />);
    expect(text(html)).toContain("Dec 22, 2:30 PM ET (lead's zone unknown)");
  });

  it("holds the viewer's half's place with an invisible, aria-hidden stand-in", () => {
    for (const variant of ["row", "cell", "inline"] as const) {
      const html = renderToString(<TwoZoneTime instant={agreed} zone={leadZone(texas)} variant={variant} withDate />);
      expect(html, variant).toMatch(/<span aria-hidden="true" class="invisible[^"]*">[^<]*Your time Dec 22, 1:30 PM ET<\/span>/i);
    }
  });

  it("says the lead's zone is unknown in every variant, not only the record's", () => {
    for (const variant of ["row", "cell", "inline"] as const) {
      const html = renderToString(<TwoZoneTime instant={agreed} zone={null} variant={variant} />);
      expect(text(html), variant).toContain("2:30 PM ET (lead's zone unknown)");
      expect(html, variant).not.toMatch(/class="sr-only"> \(lead/);
    }
  });

  it("keeps the inline and cell forms to the time", () => {
    expect(text(renderToString(<TwoZoneTime instant={agreed} zone={leadZone(texas)} />))).toBe("1:30 PM CT lead's time");
    expect(
      text(renderToString(<TwoZoneTime instant={agreed} zone={leadZone(texas)} variant="cell" withDate prefix="Agreed " />)),
    ).toBe("Agreed Dec 22, 1:30 PM CT lead's time");
  });
});
