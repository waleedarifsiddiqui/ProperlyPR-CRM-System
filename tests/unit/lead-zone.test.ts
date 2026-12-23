import { describe, expect, it } from "vitest";
import {
  AREA_CODE_LINES,
  areaCodeZone,
  knownAreaCodes,
  leadZone,
  parseAddressState,
  SPLIT_AREA_CODES,
  SPLIT_STATES,
  STATE_NAMES,
  STATE_ZONES,
  ZIP_FIRST_DIGITS,
  zoneLabel,
} from "@/lib/lead-zone";
import {
  dateIn,
  EASTERN,
  formatDayIn,
  formatEasternTime,
  formatTimeIn,
  formatWeekdayIn,
  isValidTimeZone,
  shortZoneName,
} from "@/lib/time";

/**
 * The lead's zone (unit 3.0, done rules lead-time.md 2): the mailing-address
 * state first, then the phone's area code, else unknown with nothing guessed.
 */

const US_STATES_AND_DC = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA",
  "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR",
  "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
];

describe("state zones", () => {
  it("has a valid zone and a name for all 50 states, DC and the territories", () => {
    expect(US_STATES_AND_DC).toHaveLength(51);
    for (const state of [...US_STATES_AND_DC, "PR", "VI", "GU", "AS", "MP"]) {
      expect(STATE_ZONES[state], state).toBeTruthy();
      expect(isValidTimeZone(STATE_ZONES[state]), state).toBe(true);
      expect(STATE_NAMES[state], state).toBeTruthy();
    }
    expect(Object.keys(STATE_ZONES).sort()).toEqual(Object.keys(STATE_NAMES).sort());
    expect(Object.keys(ZIP_FIRST_DIGITS).sort()).toEqual(Object.keys(STATE_NAMES).sort());
  });

  it.each([
    ["NY", "America/New_York"],
    ["DC", "America/New_York"],
    ["IL", "America/Chicago"],
    ["CO", "America/Denver"],
    ["AZ", "America/Phoenix"],
    ["CA", "America/Los_Angeles"],
    ["HI", "Pacific/Honolulu"],
    ["PR", "America/Puerto_Rico"],
  ])("%s is %s", (state, zone) => {
    expect(STATE_ZONES[state]).toBe(zone);
  });

  // Split states get their main zone (where most people live).
  it.each([
    ["TX", "America/Chicago"],
    ["FL", "America/New_York"],
    ["IN", "America/New_York"],
    ["KY", "America/New_York"],
    ["MI", "America/New_York"],
    ["TN", "America/Chicago"],
    ["KS", "America/Chicago"],
    ["NE", "America/Chicago"],
    ["ND", "America/Chicago"],
    ["SD", "America/Chicago"],
    ["ID", "America/Denver"],
    ["OR", "America/Los_Angeles"],
    ["NV", "America/Los_Angeles"],
    ["AK", "America/Anchorage"],
  ])("split state %s gets its main zone %s", (state, zone) => {
    expect(STATE_ZONES[state]).toBe(zone);
    expect(SPLIT_STATES[state]).toBeTruthy();
  });
});

describe("parseAddressState", () => {
  it.each([
    ["1 Main St, Houston, TX 77002", "TX", "Houston"],
    ["1 Main St, Houston, TX 77002-1234", "TX", "Houston"],
    ["1 Main St, Houston, TX", "TX", "Houston"],
    ["1 Main St, Houston TX 77002", "TX", "Houston"],
    ["1 Main St Houston TX 77002", "TX", null],
    ["1 Main St\nHouston, TX 77002", "TX", "Houston"],
    ["1 TEST ST, TRENTON, NJ 08608", "NJ", "Trenton"],
    ["500 ELM ST, SAN ANTONIO, TX 78205", "TX", "San Antonio"],
    ["12 Oak Ave, Seattle, Washington 98101", "WA", "Seattle"],
    ["12 Oak Ave, Charleston, West Virginia", "WV", "Charleston"],
    ["12 Oak Ave, Richmond, Virginia 23219", "VA", "Richmond"],
    ["12 Oak Ave, Concord, new hampshire 03301", "NH", "Concord"],
    ["1600 Pennsylvania Ave NW, Washington, DC 20500", "DC", "Washington"],
    ["1600 Pennsylvania Ave NW, Washington, D.C. 20500", "DC", "Washington"],
    ["1 Main St, Houston, TX 77002, USA", "TX", "Houston"],
    ["1 Main St, Houston, TX 77002 United States", "TX", "Houston"],
    ["1 Main St, Houston, Tx.", "TX", "Houston"],
    ["1 Main St, St. Louis, MO 63101", "MO", "St. Louis"],
    ["1 Main St, Winston-Salem, NC 27101", "NC", "Winston-Salem"],
    ["1 Main St, Indiana, PA 15701", "PA", "Indiana"],
    ["1 Main St, Kansas City, MO 64105", "MO", "Kansas City"],
    ["PO Box 12, San Juan, PR 00901", "PR", "San Juan"],
    ["1 Main St, Houston, TX77002", "TX", "Houston"],
    ["TX 77002", "TX", null],
    ["1 Main St, Holtsville, NY 00501", "NY", "Holtsville"],
    ["1 Main St, Brooklyn, NY 11201", "NY", "Brooklyn"],
    ["1 Main St, Juneau, AK 99801", "AK", "Juneau"],
    ["1 Main St, Suite 200, TX 77002", "TX", null],
  ])("%j → %s (%s)", (address, state, city) => {
    expect(parseAddressState(address)).toEqual({ state, city });
  });

  it.each([
    [null],
    [""],
    ["   "],
    ["1 Main St"],
    ["1 Main St, Houston"],
    // A state needs a ZIP after it or a comma before it.
    ["1 Main St Houston TX"],
    // Only a state code, not an address.
    ["TX"],
    ["Texas"],
    // ZIP alone, no state.
    ["Houston 77002"],
    // Canada and elsewhere: unknown, not guessed.
    ["100 King St W, Toronto, ON M5X 1A9"],
    ["100 King St W, Toronto, Ontario"],
    ["10 Downing St, London SW1A 2AA, United Kingdom"],
    // Two letters that aren't a state.
    ["1 Main St, Somewhere, ZZ 12345"],
    ["1 Main St, Somewhere, XX"],
    // A city named like a state, with no state or ZIP after it.
    ["1600 Pennsylvania Ave NW, Washington"],
    ["123 Main St, Indiana"],
    ["123 Main St, Nevada"],
    // No city before a state without a ZIP.
    ["1 Main St, TX"],
    ["1 Main St, Texas"],
    // A ZIP that doesn't fit the state.
    ["1600 Pennsylvania Ave NW, Washington 20500"],
    ["1 Main St, Houston, TX 90210"],
    ["1 Main St, Boston, MA 77002"],
    // Military post.
    ["Unit 2050 Box 4190, APO, AP 96278"],
  ])("gives no state for %j", (address) => {
    expect(parseAddressState(address)).toBeNull();
  });
});

describe("area codes", () => {
  it.each([
    ["713", "America/Chicago", "TX"],
    ["832", "America/Chicago", "TX"],
    ["621", "America/Chicago", "TX"],
    ["915", "America/Denver", "TX"],
    ["212", "America/New_York", "NY"],
    ["609", "America/New_York", "NJ"],
    ["312", "America/Chicago", "IL"],
    ["303", "America/Denver", "CO"],
    ["602", "America/Phoenix", "AZ"],
    ["415", "America/Los_Angeles", "CA"],
    ["907", "America/Anchorage", "AK"],
    ["808", "Pacific/Honolulu", "HI"],
    ["219", "America/Chicago", "IN"],
    ["317", "America/New_York", "IN"],
    ["423", "America/New_York", "TN"],
    ["615", "America/Chicago", "TN"],
    ["787", "America/Puerto_Rico", "PR"],
    ["416", "America/Toronto", "ON"],
    ["514", "America/Toronto", "QC"],
    ["604", "America/Vancouver", "BC"],
    ["403", "America/Edmonton", "AB"],
    ["204", "America/Winnipeg", "MB"],
  ])("%s is %s (%s)", (code, zone, region) => {
    expect(areaCodeZone(code)).toEqual({ zone, region });
  });

  it.each([
    // Toll-free and other non-geographic codes.
    ["800"], ["833"], ["844"], ["855"], ["866"], ["877"], ["888"], ["900"], ["500"], ["700"],
    // Not in service / not a code.
    ["555"], ["000"], ["999"], ["211"], ["911"],
    // Malformed.
    [""], ["12"], ["1234"], ["abc"],
  ])("%j gives no zone", (code) => {
    expect(areaCodeZone(code)).toBeNull();
  });

  it("leaves split area codes out instead of guessing", () => {
    for (const code of Object.keys(SPLIT_AREA_CODES)) {
      expect(areaCodeZone(code), code).toBeNull();
    }
    expect(Object.keys(SPLIT_AREA_CODES)).toEqual(expect.arrayContaining(["850", "605", "208", "812", "270", "308"]));
  });

  it("lists each code once, with a valid zone", () => {
    const all = AREA_CODE_LINES.flatMap(([, , codes]) => codes.split(" "));
    expect(new Set(all).size).toBe(all.length);
    expect(knownAreaCodes()).toHaveLength(all.length);
    for (const code of all) expect(code, code).toMatch(/^[2-9]\d{2}$/);
    for (const [zone] of AREA_CODE_LINES) expect(isValidTimeZone(zone), zone).toBe(true);
  });

  it("covers every state but Idaho and South Dakota (whose only codes are split) and DC", () => {
    const regions = new Set(AREA_CODE_LINES.map(([, region]) => region));
    for (const state of US_STATES_AND_DC) {
      if (state === "ID" || state === "SD") continue;
      expect(regions.has(state), state).toBe(true);
    }
  });

  it("puts each state's codes in that state's own zones", () => {
    // A code's zone is the state's main zone, except the codes of a split state's other part.
    const otherPart: Record<string, string> = { "IN 219": "America/Chicago", "TN 423": "America/New_York", "TN 729": "America/New_York", "TN 865": "America/New_York", "TX 915": "America/Denver" };
    for (const [zone, region, codes] of AREA_CODE_LINES) {
      if (!STATE_ZONES[region]) continue; // Canada
      for (const code of codes.split(" ")) {
        expect(zone, `${region} ${code}`).toBe(otherPart[`${region} ${code}`] ?? STATE_ZONES[region]);
      }
    }
  });
});

describe("leadZone", () => {
  it("uses the address state first, even when the phone says otherwise", () => {
    expect(leadZone({ mailingAddress: "1 Main St, Houston, TX 77002", phone: "2125550100" })).toEqual({
      zone: "America/Chicago",
      label: "CT",
      place: "Houston, TX",
      source: "address",
    });
  });

  it("shows the state alone when the city can't be read", () => {
    expect(leadZone({ mailingAddress: "1 Main St Houston TX 77002", phone: null })).toMatchObject({
      zone: "America/Chicago",
      place: "TX",
    });
  });

  it("falls back to the area code when the address has no usable state", () => {
    expect(leadZone({ mailingAddress: null, phone: "7135550100" })).toEqual({
      zone: "America/Chicago",
      label: "CT",
      place: "TX (area code 713)",
      source: "area_code",
    });
    expect(leadZone({ mailingAddress: "1 Main St, Houston", phone: "3035550100" })).toMatchObject({
      zone: "America/Denver",
      label: "MT",
      source: "area_code",
    });
    expect(leadZone({ mailingAddress: "100 King St W, Toronto, ON M5X 1A9", phone: "4165550100" })).toMatchObject({
      zone: "America/Toronto",
      label: "ET",
      place: "ON (area code 416)",
    });
  });

  it("gives null when neither says, and never guesses", () => {
    expect(leadZone({ mailingAddress: null, phone: null })).toBeNull();
    expect(leadZone({ mailingAddress: "", phone: "" })).toBeNull();
    expect(leadZone({ mailingAddress: "Somewhere", phone: "8005550100" })).toBeNull();
    expect(leadZone({ mailingAddress: "10 Downing St, London", phone: "8505550100" })).toBeNull();
    // Not the CRM's ten digits.
    expect(leadZone({ mailingAddress: null, phone: "713555010" })).toBeNull();
    expect(leadZone({ mailingAddress: null, phone: "+17135550100" })).toBeNull();
  });

  it.each([
    ["1 A St, Boston, MA 02108", "ET"],
    ["1 A St, Chicago, IL 60601", "CT"],
    ["1 A St, Denver, CO 80202", "MT"],
    ["1 A St, Phoenix, AZ 85004", "MST"],
    ["1 A St, Los Angeles, CA 90012", "PT"],
    ["1 A St, Anchorage, AK 99501", "AKT"],
    ["1 A St, Honolulu, HI 96813", "HT"],
  ])("labels %j as %s", (mailingAddress, label) => {
    expect(leadZone({ mailingAddress, phone: null })?.label).toBe(label);
  });
});

describe("zoneLabel", () => {
  it("has fixed labels for the US zones and Karachi", () => {
    expect(zoneLabel("America/New_York")).toBe("ET");
    expect(zoneLabel("America/Chicago")).toBe("CT");
    expect(zoneLabel("Asia/Karachi")).toBe("PKT");
  });

  it("uses Intl's short name for other zones, at the given instant", () => {
    expect(zoneLabel("Europe/Berlin", new Date("2026-12-23T12:00:00Z"))).toBe("GMT+1");
    expect(zoneLabel("Europe/Berlin", new Date("2026-07-01T12:00:00Z"))).toBe("GMT+2");
    expect(zoneLabel("UTC", new Date("2026-12-23T12:00:00Z"))).toBe("UTC");
  });
});

describe("time in any zone", () => {
  const winter = new Date("2026-12-23T15:15:00Z");
  const summer = new Date("2026-07-01T15:15:00Z");

  it("formats a time in the lead's zone and the viewer's", () => {
    expect(formatTimeIn(winter, "America/Chicago")).toBe("9:15 AM");
    expect(formatTimeIn(winter, "Asia/Karachi")).toBe("8:15 PM");
    expect(formatTimeIn(winter, "America/Phoenix")).toBe("8:15 AM");
    // Daylight saving: Chicago moves, Phoenix and Karachi don't.
    expect(formatTimeIn(summer, "America/Chicago")).toBe("10:15 AM");
    expect(formatTimeIn(summer, "America/Phoenix")).toBe("8:15 AM");
    expect(formatTimeIn(summer, "Asia/Karachi")).toBe("8:15 PM");
  });

  it("gives the date and weekday in the zone, across midnight", () => {
    const late = new Date("2026-12-23T21:30:00Z"); // 4:30 PM Eastern, 2:30 AM in Karachi the next day
    expect(dateIn(late, EASTERN)).toBe("2026-12-23");
    expect(dateIn(late, "Asia/Karachi")).toBe("2026-12-24");
    expect(formatDayIn(late, "Asia/Karachi")).toBe("Dec 24");
    expect(formatWeekdayIn(late, EASTERN)).toBe("Wed");
    expect(formatWeekdayIn(late, "Asia/Karachi")).toBe("Thu");
  });

  it("keeps the Eastern helpers as they were", () => {
    expect(formatEasternTime(winter)).toBe("10:15 AM");
    expect(formatEasternTime("2026-07-01T15:15:00Z")).toBe("11:15 AM");
  });

  it("knows valid zones and Intl's short names", () => {
    expect(isValidTimeZone("Asia/Karachi")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(shortZoneName(winter, "America/Chicago")).toBe("CST");
    expect(shortZoneName(summer, "America/Chicago")).toBe("CDT");
  });
});
