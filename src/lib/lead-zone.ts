import { shortZoneName } from "./time";

/**
 * The lead's local time zone (unit 3.0; done rules `docs/done/lead-time.md`).
 *
 * Rule 2, in this order:
 * 1. The organization's mailing-address state ("…, Houston, TX 77002").
 * 2. When the address gives no usable state, the phone's area code.
 * 3. Neither: null, and screens say "Lead's time unknown". Nothing is guessed.
 *
 * A state that spans two zones gets its main zone (where most of its people
 * live; `SPLIT_STATES` lists them). An area code that spans two zones with
 * many people on both sides is left out of the table on purpose
 * (`SPLIT_AREA_CODES`), so it gives no zone rather than a guess. Codes not in
 * the table at all (toll-free numbers, codes not yet in service, most of the
 * Caribbean) give no zone either.
 *
 * Pure and safe in the browser; nothing is stored. Screens work it out from
 * the lead's `mailingAddress` and `phone` (both on `LeadSummary`).
 */

export interface LeadZone {
  /** IANA zone, e.g. "America/Chicago". */
  zone: string;
  /** "ET", "CT", "MT", "PT", "AKT", "HT", … (see `zoneLabel`). */
  label: string;
  /** Where the zone came from, as shown: "Houston, TX" or "TX (area code 713)". */
  place: string;
  source: "address" | "area_code";
}

const EASTERN = "America/New_York";
const CENTRAL = "America/Chicago";
const MOUNTAIN = "America/Denver";
const ARIZONA = "America/Phoenix";
const PACIFIC = "America/Los_Angeles";
const ALASKA = "America/Anchorage";
const HAWAII = "Pacific/Honolulu";

/** Two-letter code → full name, for addresses that spell the state out. */
export const STATE_NAMES: Record<string, string> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
  PR: "Puerto Rico",
  VI: "Virgin Islands",
  GU: "Guam",
  AS: "American Samoa",
  MP: "Northern Mariana Islands",
};

/** US state (and territory) → its main IANA zone. */
export const STATE_ZONES: Record<string, string> = {
  // Eastern
  CT: EASTERN, DE: EASTERN, DC: EASTERN, FL: EASTERN, GA: EASTERN, IN: EASTERN, KY: EASTERN, ME: EASTERN,
  MD: EASTERN, MA: EASTERN, MI: EASTERN, NH: EASTERN, NJ: EASTERN, NY: EASTERN, NC: EASTERN, OH: EASTERN,
  PA: EASTERN, RI: EASTERN, SC: EASTERN, VT: EASTERN, VA: EASTERN, WV: EASTERN,
  // Central
  AL: CENTRAL, AR: CENTRAL, IL: CENTRAL, IA: CENTRAL, KS: CENTRAL, LA: CENTRAL, MN: CENTRAL, MS: CENTRAL,
  MO: CENTRAL, NE: CENTRAL, ND: CENTRAL, OK: CENTRAL, SD: CENTRAL, TN: CENTRAL, TX: CENTRAL, WI: CENTRAL,
  // Mountain (Arizona keeps standard time all year)
  CO: MOUNTAIN, ID: MOUNTAIN, MT: MOUNTAIN, NM: MOUNTAIN, UT: MOUNTAIN, WY: MOUNTAIN, AZ: ARIZONA,
  // Pacific
  CA: PACIFIC, NV: PACIFIC, OR: PACIFIC, WA: PACIFIC,
  AK: ALASKA,
  HI: HAWAII,
  // Territories
  PR: "America/Puerto_Rico",
  VI: "America/St_Thomas",
  GU: "Pacific/Guam",
  MP: "Pacific/Saipan",
  AS: "Pacific/Pago_Pago",
};

/**
 * States that span two zones, with the part that isn't on the main zone.
 * The main zone is used for the whole state (a lead in El Paso shows Central).
 */
export const SPLIT_STATES: Record<string, string> = {
  AK: "Alaska time; the western Aleutians are on Hawaii time",
  FL: "Eastern; the western Panhandle (Pensacola, Panama City) is Central",
  ID: "Mountain; the northern Panhandle (Coeur d'Alene, Moscow) is Pacific",
  IN: "Eastern; the north-west (Gary) and south-west (Evansville) corners are Central",
  KS: "Central; four western counties are Mountain",
  KY: "Eastern; the western half (Bowling Green, Paducah) is Central",
  MI: "Eastern; four Upper Peninsula counties on the Wisconsin border are Central",
  ND: "Central; the south-west is Mountain",
  NE: "Central; the western Panhandle (Scottsbluff) is Mountain",
  NV: "Pacific; West Wendover is Mountain",
  OR: "Pacific; most of Malheur County (Ontario) is Mountain",
  SD: "Central; the western half (Rapid City) is Mountain",
  TN: "Central; East Tennessee (Knoxville, Chattanooga) is Eastern",
  TX: "Central; El Paso and Hudspeth counties are Mountain",
  AZ: "Arizona time all year (no daylight saving); the Navajo Nation keeps daylight saving",
};

/*
 * Area code → zone and region: every US geographic area code in service or
 * announced as an overlay (checked against NANPA's list, December 2026)
 * except the split ones below, plus the US territories and the larger
 * Canadian ones. Each line: zone, region, codes.
 */
export const AREA_CODE_LINES: readonly [zone: string, region: string, codes: string][] = [
  [CENTRAL, "AL", "205 251 256 334 483 659 938"],
  [ALASKA, "AK", "907"],
  [ARIZONA, "AZ", "480 520 602 623 928"],
  [CENTRAL, "AR", "327 479 501 870"],
  [
    PACIFIC,
    "CA",
    "209 213 279 310 323 341 350 357 369 408 415 424 442 510 530 559 562 619 626 628 650 657 661 669 707 714 738 747 760 805 818 820 831 837 840 858 909 916 925 949 951",
  ],
  [MOUNTAIN, "CO", "303 719 720 748 970 983"],
  [EASTERN, "CT", "203 475 860 959"],
  [EASTERN, "DE", "302"],
  [EASTERN, "DC", "202 771"],
  [EASTERN, "FL", "239 305 321 324 352 386 407 561 645 656 689 727 728 754 772 786 813 863 904 941 954"],
  [EASTERN, "GA", "229 404 470 478 678 706 762 770 912 943"],
  [HAWAII, "HI", "808"],
  [CENTRAL, "IL", "217 224 309 312 331 447 464 618 630 708 730 773 779 815 847 861 872"],
  [CENTRAL, "IN", "219"],
  [EASTERN, "IN", "260 317 463 574 765"],
  [CENTRAL, "IA", "319 515 563 641 712"],
  [CENTRAL, "KS", "316 620 785 913"],
  [EASTERN, "KY", "502 606 859"],
  [CENTRAL, "LA", "225 318 337 457 504 985"],
  [EASTERN, "ME", "207"],
  [EASTERN, "MD", "227 240 301 410 443 667"],
  [EASTERN, "MA", "339 351 413 508 617 774 781 857 978"],
  [EASTERN, "MI", "231 248 269 313 517 586 616 679 734 810 906 947 989"],
  [CENTRAL, "MN", "218 320 507 612 651 763 924 952"],
  [CENTRAL, "MS", "228 471 601 662 769"],
  [CENTRAL, "MO", "235 314 417 557 573 636 660 816 975"],
  [MOUNTAIN, "MT", "406"],
  [CENTRAL, "NE", "402 531"],
  [PACIFIC, "NV", "702 725 775"],
  [EASTERN, "NH", "603"],
  [EASTERN, "NJ", "201 551 609 640 732 848 856 862 908 973"],
  [MOUNTAIN, "NM", "505 575"],
  [EASTERN, "NY", "212 315 329 332 347 363 465 516 518 585 607 624 631 646 680 716 718 838 845 914 917 929 934"],
  [EASTERN, "NC", "252 336 472 704 743 828 910 919 980 984"],
  [CENTRAL, "ND", "701"],
  [EASTERN, "OH", "216 220 234 283 326 330 380 419 436 440 513 567 614 740 937"],
  [CENTRAL, "OK", "405 539 572 580 918"],
  [PACIFIC, "OR", "458 503 541 971"],
  [EASTERN, "PA", "215 223 267 272 412 445 484 570 582 610 717 724 814 835 878"],
  [EASTERN, "RI", "401"],
  [EASTERN, "SC", "803 821 839 843 854 864"],
  [EASTERN, "TN", "423 729 865"],
  [CENTRAL, "TN", "615 629 731 901 931"],
  [
    CENTRAL,
    "TX",
    "210 214 254 281 325 346 361 409 430 432 469 512 621 682 713 726 737 806 817 830 832 903 936 940 945 956 972 979",
  ],
  [MOUNTAIN, "TX", "915"],
  [MOUNTAIN, "UT", "385 435 801"],
  [EASTERN, "VT", "802"],
  [EASTERN, "VA", "276 434 540 571 686 703 757 804 826 948"],
  [PACIFIC, "WA", "206 253 360 425 509 564"],
  [EASTERN, "WV", "304 681"],
  [CENTRAL, "WI", "262 274 353 414 534 608 715 920"],
  [MOUNTAIN, "WY", "307"],
  // Territories
  ["America/Puerto_Rico", "PR", "787 939"],
  ["America/St_Thomas", "VI", "340"],
  ["Pacific/Guam", "GU", "671"],
  ["Pacific/Saipan", "MP", "670"],
  ["Pacific/Pago_Pago", "AS", "684"],
  // Canada (the larger codes; Ontario's 807 is split and left out)
  ["America/Toronto", "ON", "226 249 289 343 365 382 416 437 519 548 613 647 683 705 742 753 905 942"],
  ["America/Toronto", "QC", "263 354 367 418 438 450 468 514 579 581 819 873"],
  ["America/Vancouver", "BC", "236 250 257 604 672 778"],
  ["America/Edmonton", "AB", "368 403 587 780 825"],
  ["America/Winnipeg", "MB", "204 431 584"],
  ["America/Regina", "SK", "306 474 639"],
  ["America/Halifax", "NS/PE", "782 902"],
  ["America/Moncton", "NB", "428 506"],
  ["America/St_Johns", "NL", "709 879"],
];

/**
 * Area codes deliberately left out because many people live on each side of
 * a zone line: no zone rather than a guess (rule 2).
 */
export const SPLIT_AREA_CODES: Record<string, string> = {
  "850": "Florida Panhandle: Tallahassee Eastern, Pensacola and Panama City Central",
  "448": "Florida Panhandle (overlay of 850)",
  "812": "Southern Indiana: Evansville Central, Bloomington Eastern",
  "930": "Southern Indiana (overlay of 812)",
  "270": "Western Kentucky: mostly Central, Elizabethtown area Eastern",
  "364": "Western Kentucky (overlay of 270)",
  "308": "Western Nebraska: Scottsbluff Mountain, North Platte and Kearney Central",
  "605": "South Dakota: Rapid City Mountain, Sioux Falls Central",
  "208": "Idaho: Boise Mountain, the northern Panhandle Pacific",
  "986": "Idaho (overlay of 208)",
  "807": "North-western Ontario: Thunder Bay Eastern, Kenora Central",
};

const AREA_CODES: ReadonlyMap<string, { zone: string; region: string }> = (() => {
  const map = new Map<string, { zone: string; region: string }>();
  for (const [zone, region, codes] of AREA_CODE_LINES) {
    for (const code of codes.split(" ")) map.set(code, { zone, region });
  }
  return map;
})();

/** The zone and region of a 3-digit area code, or null when it isn't in the table. */
export function areaCodeZone(areaCode: string): { zone: string; region: string } | null {
  if (!/^\d{3}$/.test(areaCode)) return null;
  return AREA_CODES.get(areaCode) ?? null;
}

/** Every area code in the table (for tests). */
export function knownAreaCodes(): string[] {
  return [...AREA_CODES.keys()];
}

// Longest names first, so "West Virginia" wins over "Virginia".
const NAME_TO_CODE = new Map(Object.entries(STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code]));
const NAME_PATTERN = [...NAME_TO_CODE.keys()]
  .sort((a, b) => b.length - a.length)
  .map((name) => name.replace(/ /g, "\\s+"))
  .join("|");
const ENDS_WITH_NAME = new RegExp(`(^|[\\s,])(${NAME_PATTERN})$`, "i");
const ENDS_WITH_CODE = /(^|[\s,])([A-Za-z]{2})$/;

/**
 * The first digit of each state's ZIP codes (USPS's national areas). A ZIP
 * that doesn't fit the state means the address can't be read with confidence
 * ("…, Washington 20500" is the city of Washington, DC, not the state).
 */
export const ZIP_FIRST_DIGITS: Record<string, string> = {
  CT: "0", MA: "0", ME: "0", NH: "0", NJ: "0", PR: "0", RI: "0", VT: "0", VI: "0",
  NY: "01", DE: "1", PA: "1",
  DC: "2", MD: "2", NC: "2", SC: "2", VA: "2", WV: "2",
  AL: "3", FL: "3", GA: "3", MS: "3", TN: "3",
  IN: "4", KY: "4", MI: "4", OH: "4",
  IA: "5", MN: "5", MT: "5", ND: "5", SD: "5", WI: "5",
  IL: "6", KS: "6", MO: "6", NE: "6",
  AR: "7", LA: "7", OK: "7", TX: "7",
  AZ: "8", CO: "8", ID: "8", NM: "8", NV: "8", UT: "8", WY: "8",
  AK: "9", CA: "9", HI: "9", OR: "9", WA: "9", GU: "9", AS: "9", MP: "9",
};

/**
 * The state at the end of a US mailing address, and the city before it when
 * it reads cleanly: "1 Main St, Houston, TX 77002" → { state: "TX", city:
 * "Houston" }. Accepts a two-letter code or the full name, a ZIP or ZIP+4
 * after it, and a trailing "USA". A ZIP must fit the state (its first digit;
 * a few border ZIPs, such as El Paso's 885xx, don't, and fall back to the area code).
 * Without a ZIP the state must follow a comma and a city ("Houston, TX"), so
 * a street's last word or a city named like a state ("…, Washington",
 * "…, Indiana") is never read as one. Anything else (no state, a Canadian
 * province, a code that isn't a state) gives null.
 */
export function parseAddressState(address: string | null | undefined): { state: string; city: string | null } | null {
  if (!address) return null;
  let text = address
    .replace(/[\r\n]+/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
  // A trailing country, then trailing punctuation.
  text = text.replace(/[\s,]+(U\.?S\.?A?\.?|United States(\s+of\s+America)?)$/i, "");
  text = text.replace(/[\s,.;]+$/, "");

  let zipCode: string | null = null;
  const zip = /(^|\D)(\d{5})(-\d{4})?$/.exec(text);
  if (zip) {
    zipCode = zip[2];
    text = text.slice(0, zip.index + zip[1].length).replace(/[\s,.]+$/, "");
  }
  // "D.C." → "DC" (its last dot already went with the trailing punctuation).
  text = text.replace(/(^|[\s,])D\.\s?C$/i, "$1DC");

  let state: string | null = null;
  let before = "";
  let separator = "";
  const byName = ENDS_WITH_NAME.exec(text);
  if (byName) {
    state = NAME_TO_CODE.get(byName[2].toLowerCase().replace(/\s+/g, " ")) ?? null;
    separator = byName[1];
    before = text.slice(0, byName.index);
  } else {
    const byCode = ENDS_WITH_CODE.exec(text);
    if (byCode && Object.prototype.hasOwnProperty.call(STATE_ZONES, byCode[2].toUpperCase())) {
      state = byCode[2].toUpperCase();
      separator = byCode[1];
      before = text.slice(0, byCode.index);
    }
  }
  if (!state) return null;
  const afterComma = separator === "," || /,\s*$/.test(before);
  const city = cityBefore(before, afterComma);
  if (zipCode) {
    if (!ZIP_FIRST_DIGITS[state]?.includes(zipCode[0])) return null;
  } else if (!afterComma || city === null) {
    // Without a ZIP, only "City, TX" counts.
    return null;
  }
  return { state, city };
}

/** The last comma-separated part before the state, if it reads as a city name. */
function cityBefore(before: string, commaBeforeState: boolean): string | null {
  const trimmed = before.replace(/[\s,]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(",");
  // "123 Main St Houston TX 77002": no comma, the city can't be told from the street.
  if (parts.length === 1 && !commaBeforeState) return null;
  const city = parts[parts.length - 1].trim();
  if (!city || city.length > 40 || /\d/.test(city) || !/^[A-Za-z][A-Za-z .'-]*$/.test(city)) return null;
  return city === city.toUpperCase() ? titleWords(city) : city;
}

/** "SAN ANTONIO" → "San Antonio". */
function titleWords(text: string): string {
  return text.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, gap: string, ch: string) => gap + ch.toUpperCase());
}

/** Fixed labels; anything else gets Intl's short name ("GMT+3"). */
const ZONE_LABELS: Record<string, string> = {
  [EASTERN]: "ET",
  "America/Detroit": "ET",
  "America/Toronto": "ET",
  "America/Indiana/Indianapolis": "ET",
  "America/Kentucky/Louisville": "ET",
  [CENTRAL]: "CT",
  "America/Winnipeg": "CT",
  "America/Regina": "CST",
  [MOUNTAIN]: "MT",
  "America/Edmonton": "MT",
  "America/Boise": "MT",
  [ARIZONA]: "MST",
  [PACIFIC]: "PT",
  "America/Vancouver": "PT",
  [ALASKA]: "AKT",
  [HAWAII]: "HT",
  "America/Halifax": "AT",
  "America/Moncton": "AT",
  "America/St_Johns": "NT",
  "America/Puerto_Rico": "AST",
  "America/St_Thomas": "AST",
  "Pacific/Guam": "ChST",
  "Pacific/Saipan": "ChST",
  "Pacific/Pago_Pago": "SST",
  "Asia/Karachi": "PKT",
};

/**
 * The short label shown after a time: "ET", "CT", "MT", "PT", "AKT", "HT",
 * "PKT", or Intl's short name for other zones ("GMT+4", "CET").
 */
export function zoneLabel(zone: string, at?: Date | string): string {
  // Intl's name can change with daylight saving, so it is read at `at` (now by default).
  return ZONE_LABELS[zone] ?? shortZoneName(at ?? new Date(), zone);
}

/**
 * The lead's zone (rule 2): the mailing-address state first, then the phone's
 * area code, else null. `phone` is the CRM's ten digits (src/lib/phone.ts).
 */
export function leadZone(lead: { mailingAddress: string | null; phone: string | null }): LeadZone | null {
  const parsed = parseAddressState(lead.mailingAddress);
  if (parsed) {
    const zone = STATE_ZONES[parsed.state];
    return {
      zone,
      label: zoneLabel(zone),
      place: parsed.city ? `${parsed.city}, ${parsed.state}` : parsed.state,
      source: "address",
    };
  }
  const digits = lead.phone && /^\d{10}$/.test(lead.phone) ? lead.phone : null;
  const code = digits?.slice(0, 3);
  const found = code ? areaCodeZone(code) : null;
  if (code && found) {
    return {
      zone: found.zone,
      label: zoneLabel(found.zone),
      place: `${found.region} (area code ${code})`,
      source: "area_code",
    };
  }
  return null;
}
