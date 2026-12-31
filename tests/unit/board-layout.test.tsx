import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { leads, organizations, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  BOARD_ASSUMED_WIDTH,
  BOARD_COLUMN_MIN,
  BOARD_FULL_WIDTH,
  BOARD_GAP,
  BOARD_RAIL_WIDTH,
  BOARD_STATUSES,
  BOARD_WIDTH_COOKIE,
  boardColumnRoom,
  countByStatus,
  DEFAULT_PINNED,
  fitBoard,
  isDefaultPins,
  parseBoardPins,
  parseBoardWidth,
  pinsFromStored,
  sameBoardFit,
  setPinned,
  splitBoard,
  toggleOpenParked,
} from "@/lib/board-layout";
import { matchesQuery, parseLeadQuery } from "@/lib/lead-query";
import type { LeadSummary } from "@/lib/lead-types";
import { LEAD_STATUSES, type LeadStatus } from "@/lib/status-values";
import { resetBoardPinsAction, saveBoardPinsAction } from "@/app/actions/board";
import { BoardPinsProvider, ColumnsMenu } from "@/components/leads/board-pins";
import { PipelineBoard } from "@/components/leads/pipeline-board";
import { LeadStore, LeadStoreProvider } from "@/components/workspace/live";
import { getMyBoardPins, resetMyBoardPins, saveMyBoardPins } from "@/server/board-pins";
import { InvalidInputError } from "@/server/errors";
import { listBoardLeads } from "@/server/leads";
import { setupTestDb } from "../helpers/db";
import { userByEmail, type TestSession } from "../helpers/session";

/**
 * Units 1.2c and 1.2d, the pipeline board's computer layout
 * (docs/done/board-layout.md):
 *
 * - rule 1: the width maths (each column at least 160 px beside the rail) and
 *   folding: the rightmost pins fold into the rail until the rest fit, the
 *   pins themselves unchanged; the `board:` variant is just the `lg` line;
 * - rule 2: the default pins and parked statuses, Do not call off the board;
 * - rule 3: opening and closing a parked or folded status, one at a time, one
 *   more pin folding while it is open;
 * - rule 5: per-person pins stored on the person's own row, reset to default;
 * - rule 6: counts from the leads that match the search and filters, a parked
 *   status with no leads still counted;
 * - the board's server HTML: the columns that fit, folded pins and parked
 *   statuses in the rail, the phone list kept, no "too narrow" fallback.
 *
 * Server functions run for real against a seeded in-memory database, with
 * `requireUser()` reading the test session.
 */

const session = vi.hoisted(() => ({ user: null, db: null }) as TestSession);

vi.mock("@/server/auth", () => ({
  requireUser: vi.fn(async () => {
    if (!session.user) throw new Error("NEXT_REDIRECT /sign-in");
    return session.user;
  }),
  requireAdmin: vi.fn(async () => {
    throw new Error("not used here");
  }),
}));
vi.mock("@/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/client")>()),
  getDb: async () => session.db,
}));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
// The board's client hooks that need the workspace shell, for the server-HTML tests.
vi.mock("@/components/workspace/toasts", () => ({ useToast: () => () => {} }));
vi.mock("@/components/workspace/workspace-provider", () => ({ useWorkspace: () => ({ openLead: () => {} }) }));

const db = setupTestDb();

type User = Awaited<ReturnType<typeof userByEmail>>;
let sehar: User;
let eman: User;

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unit-test-auth-secret-0123456789abcdef");
  session.db = db();
  await seedDatabase(db(), { now: new Date(), env: { NODE_ENV: "test" } });
  sehar = await userByEmail(db(), "sehar@properlypr.com");
  eman = await userByEmail(db(), "eman@properlypr.com");
});

afterEach(() => {
  session.user = null;
});

// --- Rule 2: pinned and parked ----------------------------------------------------------

describe("pinned and parked (rule 2)", () => {
  it("pins New, No answer, Voicemail, Callback requested, Email requested, Interested and Meeting booked by default", () => {
    expect(DEFAULT_PINNED).toEqual([
      "new",
      "no_answer",
      "voicemail",
      "callback_requested",
      "email_requested",
      "interested",
      "meeting_booked",
    ]);
    expect(splitBoard(DEFAULT_PINNED).parked).toEqual([
      "not_connected",
      "requested_more_info",
      "missed_meeting",
      "nurture",
      "closed_for_now",
      "not_interested",
    ]);
  });

  it("puts every status but Do not call on the board, each exactly once", () => {
    expect(BOARD_STATUSES).toHaveLength(13);
    expect(new Set(BOARD_STATUSES).size).toBe(13);
    expect(BOARD_STATUSES).not.toContain("do_not_call");
    expect([...BOARD_STATUSES, "do_not_call"].sort()).toEqual([...LEAD_STATUSES].sort());
    for (const pins of [[], DEFAULT_PINNED, BOARD_STATUSES]) {
      const { pinned, parked } = splitBoard(pins);
      expect([...pinned, ...parked].sort()).toEqual([...BOARD_STATUSES].sort());
      expect(pinned.filter((s) => parked.includes(s))).toEqual([]);
    }
  });

  it("keeps the board's order whatever order the pins come in", () => {
    expect(splitBoard(["nurture", "new", "interested"]).pinned).toEqual(["new", "interested", "nurture"]);
    expect(setPinned(DEFAULT_PINNED, "nurture", true)).toEqual([...DEFAULT_PINNED, "nurture"]);
    expect(setPinned(DEFAULT_PINNED, "voicemail", false)).toEqual(DEFAULT_PINNED.filter((s) => s !== "voicemail"));
    expect(setPinned(DEFAULT_PINNED, "do_not_call", true)).toEqual(DEFAULT_PINNED);
  });
});

// --- Rule 5: the Columns control's input and storage --------------------------------------

describe("reading and checking pins (rule 5)", () => {
  it("accepts any list of board statuses, dropping repeats, in board order; none and all are allowed", () => {
    expect(parseBoardPins(["interested", "new", "new"])).toEqual({ ok: true, pins: ["new", "interested"] });
    expect(parseBoardPins([])).toEqual({ ok: true, pins: [] });
    expect(parseBoardPins([...BOARD_STATUSES].reverse())).toEqual({ ok: true, pins: [...BOARD_STATUSES] });
  });

  it("refuses Do not call, unknown values and anything that isn't a list", () => {
    expect(parseBoardPins(["new", "do_not_call"])).toMatchObject({ ok: false, error: expect.stringMatching(/Do not call/) });
    expect(parseBoardPins(["new", "won"])).toMatchObject({ ok: false });
    expect(parseBoardPins([1])).toMatchObject({ ok: false });
    expect(parseBoardPins("new")).toMatchObject({ ok: false });
    expect(parseBoardPins(null)).toMatchObject({ ok: false });
    expect(parseBoardPins({ 0: "new" })).toMatchObject({ ok: false });
    expect(parseBoardPins(Array.from({ length: 100 }, () => "new"))).toMatchObject({ ok: false });
  });

  it("reads null as the defaults and ignores stored values that are no longer on the board", () => {
    expect(pinsFromStored(null)).toEqual(DEFAULT_PINNED);
    expect(pinsFromStored(undefined)).toEqual(DEFAULT_PINNED);
    expect(pinsFromStored([])).toEqual([]);
    expect(pinsFromStored(["nurture", "do_not_call", "gone", "new"])).toEqual(["new", "nurture"]);
    expect(isDefaultPins([...DEFAULT_PINNED].reverse())).toBe(true);
    expect(isDefaultPins(DEFAULT_PINNED.slice(1))).toBe(false);
  });
});

describe("per-person pins on the server (rule 5)", () => {
  async function storedFor(userId: string) {
    const [row] = await db().select({ pins: users.boardPinnedStatuses }).from(users).where(eq(users.id, userId));
    return row.pins;
  }

  it("starts everyone on the defaults, saves each person's own pins on their row, and leaves others alone", async () => {
    session.user = sehar;
    expect(await getMyBoardPins()).toEqual(DEFAULT_PINNED);
    expect(await saveMyBoardPins(["nurture", "new", "missed_meeting"])).toEqual(["new", "missed_meeting", "nurture"]);
    // Stored on Sehar's row (so every device she signs in on gets it), read back on the next visit.
    expect(await storedFor(sehar.id)).toEqual(["new", "missed_meeting", "nurture"]);
    expect(await getMyBoardPins()).toEqual(["new", "missed_meeting", "nurture"]);

    session.user = eman;
    expect(await getMyBoardPins()).toEqual(DEFAULT_PINNED);
    expect(await storedFor(eman.id)).toBeNull();

    session.user = sehar;
    expect(await getMyBoardPins()).toEqual(["new", "missed_meeting", "nurture"]);
  });

  it("Reset to default forgets the choice (null), so the board shows the defaults again", async () => {
    session.user = eman;
    await saveMyBoardPins([]);
    expect(await getMyBoardPins()).toEqual([]);
    expect(await resetMyBoardPins()).toEqual(DEFAULT_PINNED);
    expect(await storedFor(eman.id)).toBeNull();
    expect(await resetBoardPinsAction()).toEqual({ ok: true, data: [...DEFAULT_PINNED] });
  });

  it("refuses Do not call and unknown statuses, and changes nothing", async () => {
    session.user = sehar;
    await saveMyBoardPins(["new"]);
    await expect(saveMyBoardPins(["new", "do_not_call"])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(saveMyBoardPins("everything")).rejects.toBeInstanceOf(InvalidInputError);
    expect(await saveBoardPinsAction(["won"])).toEqual({ ok: false, error: "That isn't a status on the board." });
    expect(await getMyBoardPins()).toEqual(["new"]);
    expect(await saveBoardPinsAction(["voicemail", "new"])).toEqual({ ok: true, data: ["new", "voicemail"] });
  });

  it("the database refuses a pinned Do not call even if the code had a bug", async () => {
    await expect(
      db().update(users).set({ boardPinnedStatuses: ["new", "do_not_call"] }).where(eq(users.id, sehar.id)),
    ).rejects.toThrow();
  });

  it("refuses anyone not signed in", async () => {
    session.user = null;
    await expect(getMyBoardPins()).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(saveMyBoardPins(["new"])).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(resetMyBoardPins()).rejects.toThrow(/NEXT_REDIRECT/);
  });
});

// --- Rule 1: no sideways scroll -----------------------------------------------------------

/** Each column's width on a board exactly `width` wide, with `columns` columns beside the rail (or with no rail). */
const columnWidth = (width: number, columns: number, rail = true) =>
  (width - (rail ? BOARD_RAIL_WIDTH + columns * BOARD_GAP : (columns - 1) * BOARD_GAP)) / columns;

/** The narrowest board that shows `n` columns beside the rail at 160 px each: n × (160 + 8) + 184. */
const fits = (n: number) => n * (BOARD_COLUMN_MIN + BOARD_GAP) + BOARD_RAIL_WIDTH;

/** A small seeded random, so the property checks below are the same on every run. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("the width maths (rule 1)", () => {
  it("fits n columns beside the rail when the board is n × 168 + 184 px wide, never one under 160 px", () => {
    expect(BOARD_COLUMN_MIN).toBe(160);
    expect(BOARD_GAP).toBe(8);
    expect(BOARD_RAIL_WIDTH).toBe(184);
    for (let n = 0; n <= 13; n++) {
      expect(boardColumnRoom(fits(n))).toBe(n);
      expect(boardColumnRoom(fits(n) + 167)).toBe(n);
      if (n > 0) {
        expect(boardColumnRoom(fits(n) - 1)).toBe(n - 1);
        expect(columnWidth(fits(n), n)).toBe(BOARD_COLUMN_MIN);
        expect(columnWidth(fits(n) - 1, n)).toBeLessThan(BOARD_COLUMN_MIN);
      }
    }
    expect(boardColumnRoom(0)).toBe(0);
    expect(boardColumnRoom(-50)).toBe(0);
    expect(boardColumnRoom(Number.NaN)).toBe(0);
    expect(boardColumnRoom(Number.POSITIVE_INFINITY)).toBe(0);
    // Every status with no rail: 13 at 160 px and 12 gaps.
    expect(BOARD_FULL_WIDTH).toBe(13 * 160 + 12 * 8);
    expect(columnWidth(BOARD_FULL_WIDTH, 13, false)).toBe(BOARD_COLUMN_MIN);
  });

  it("re-renders only when a resize could change the split", () => {
    expect(sameBoardFit(fits(7), fits(8) - 1)).toBe(true);
    expect(sameBoardFit(fits(7) - 1, fits(7))).toBe(false);
    expect(sameBoardFit(1000.4, 1000.9)).toBe(true);
    // 2175 and 2176 both have room for 11 beside a rail, but only 2176 fits all 13 with no rail.
    expect(boardColumnRoom(BOARD_FULL_WIDTH - 1)).toBe(boardColumnRoom(BOARD_FULL_WIDTH));
    expect(sameBoardFit(BOARD_FULL_WIDTH - 1, BOARD_FULL_WIDTH)).toBe(false);
  });

  it("assumes a 1366 px laptop window before the board is measured: five of the seven defaults", () => {
    expect(BOARD_ASSUMED_WIDTH).toBe(1366 - 240 - 48);
    expect(fitBoard(BOARD_ASSUMED_WIDTH, DEFAULT_PINNED).columns).toEqual(DEFAULT_PINNED.slice(0, 5));
  });

  it("puts the `board:` layout on every window `lg` or wider, with no width thresholds left in the CSS", () => {
    const css = readFileSync(path.join(process.cwd(), "src", "app", "globals.css"), "utf8");
    expect(css).toMatch(/@custom-variant board \{\s*@media \(width >= 64rem\) \{\s*@slot;\s*\}\s*\}/);
    expect(css).not.toMatch(/@container pipeline/);
    expect(css).not.toMatch(/data-board-min/);
  });
});

describe("folding pins into the rail (rule 1)", () => {
  it("shows every pin as a column while they all fit, the rest of the board in the rail", () => {
    const wide = fitBoard(fits(7), DEFAULT_PINNED);
    expect(wide).toEqual({
      columns: [...DEFAULT_PINNED],
      folded: [],
      parked: splitBoard(DEFAULT_PINNED).parked,
      open: null,
      rail: true,
    });
    expect(fitBoard(5000, DEFAULT_PINNED).columns).toEqual(DEFAULT_PINNED);
  });

  it("folds the rightmost pin one pixel under the exact fit, and brings it back at the exact fit, for every number of pins", () => {
    for (let n = 1; n <= 12; n++) {
      const pins = BOARD_STATUSES.slice(0, n);
      const exact = fitBoard(fits(n), pins);
      expect(exact.columns).toEqual(pins);
      expect(exact.folded).toEqual([]);
      expect(columnWidth(fits(n), exact.columns.length)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
      const under = fitBoard(fits(n) - 1, pins);
      expect(under.columns).toEqual(pins.slice(0, n - 1));
      expect(under.folded).toEqual([pins[n - 1]]);
      expect(under.rail).toBe(true);
    }
  });

  it("folds the seven defaults at common laptop widths (board = window − 288 px), from the right", () => {
    const at = (window: number) => fitBoard(window - 288, DEFAULT_PINNED);
    expect(at(1366).columns).toEqual(["new", "no_answer", "voicemail", "callback_requested", "email_requested"]);
    expect(at(1366).folded).toEqual(["interested", "meeting_booked"]);
    expect(at(1440).columns).toHaveLength(5);
    expect(at(1536).columns).toHaveLength(6);
    expect(at(1536).folded).toEqual(["meeting_booked"]);
    expect(at(1680).columns).toHaveLength(7);
    expect(at(1024).columns).toEqual(["new", "no_answer", "voicemail"]);
  });

  it("with nothing pinned: no columns, nothing folded, all 13 in the rail", () => {
    for (const width of [0, 400, fits(3), 3000]) {
      const fit = fitBoard(width, []);
      expect(fit.columns).toEqual([]);
      expect(fit.folded).toEqual([]);
      expect(fit.parked).toEqual(BOARD_STATUSES);
      expect(fit.rail).toBe(true);
    }
  });

  it("with all 13 pinned: no rail while they all fit; narrower, a rail with the rightmost folded", () => {
    const all = [...BOARD_STATUSES];
    expect(fitBoard(BOARD_FULL_WIDTH, all)).toEqual({ columns: all, folded: [], parked: [], open: null, rail: false });
    const under = fitBoard(BOARD_FULL_WIDTH - 1, all);
    expect(under.rail).toBe(true);
    // A rail now takes 184 px, so 11 fit beside it and two fold.
    expect(under.columns).toEqual(all.slice(0, 11));
    expect(under.folded).toEqual(["closed_for_now", "not_interested"]);
    expect(columnWidth(BOARD_FULL_WIDTH - 1, 11)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
    expect(fitBoard(fits(4), all).columns).toEqual(all.slice(0, 4));
  });

  it("on a board too narrow for any column, folds every pin rather than squeezing one", () => {
    const fit = fitBoard(fits(1) - 1, DEFAULT_PINNED);
    expect(fit.columns).toEqual([]);
    expect(fit.folded).toEqual(DEFAULT_PINNED);
  });

  it("always folds from the right, never changes the pins, and never puts a column under 160 px (any pins, any width)", () => {
    const next = random(1202);
    for (let round = 0; round < 2000; round++) {
      const pins = BOARD_STATUSES.filter(() => next() < 0.55);
      const frozen = [...pins];
      const width = Math.floor(next() * 2600);
      const parkedOrPinned = BOARD_STATUSES[Math.floor(next() * BOARD_STATUSES.length)];
      const open = next() < 0.4 ? parkedOrPinned : null;
      const fit = fitBoard(width, pins, open);
      expect(pins).toEqual(frozen);
      const pinned = splitBoard(pins).pinned;
      // Columns and folded together are exactly the pins, in board order, each once; parked is the rest.
      expect([...fit.columns, ...fit.folded].sort()).toEqual([...pinned].sort());
      expect(fit.parked).toEqual(splitBoard(pins).parked);
      // From the right: the columns are the leftmost pins (leaving out the open one).
      const order = fit.open ? pinned.filter((s) => s !== fit.open) : pinned;
      expect(fit.columns).toEqual(order.slice(0, fit.columns.length));
      const shown = fit.columns.length + (fit.open ? 1 : 0);
      if (shown > 0 && (fit.columns.length > 0 || width >= fits(1))) {
        expect(columnWidth(width, shown, fit.rail)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
      }
      // Nothing folds while there was room for it.
      if (fit.folded.length > (fit.open && pinned.includes(fit.open) ? 1 : 0)) {
        expect(columnWidth(width, shown + 1, true)).toBeLessThan(BOARD_COLUMN_MIN);
      }
    }
  });
});

// --- Rule 3: opening a parked status ----------------------------------------------------------

describe("opening a parked status (rule 3)", () => {
  const rail = (pins: readonly LeadStatus[], width = 5000) => {
    const fit = fitBoard(width, pins);
    return [...fit.folded, ...fit.parked];
  };

  it("opens a rail row, closes it on a second click, and keeps one open at a time", () => {
    let open: LeadStatus | null = null;
    open = toggleOpenParked(open, "nurture", rail(DEFAULT_PINNED));
    expect(open).toBe("nurture");
    open = toggleOpenParked(open, "closed_for_now", rail(DEFAULT_PINNED));
    expect(open).toBe("closed_for_now");
    open = toggleOpenParked(open, "closed_for_now", rail(DEFAULT_PINNED));
    expect(open).toBeNull();
  });

  it("does nothing for a status with no rail row; a folded pin has one and opens", () => {
    expect(toggleOpenParked("nurture", "new", rail(DEFAULT_PINNED))).toBe("nurture");
    expect(toggleOpenParked(null, "meeting_booked", rail(DEFAULT_PINNED))).toBeNull();
    expect(toggleOpenParked(null, "meeting_booked", rail(DEFAULT_PINNED, 1078))).toBe("meeting_booked");
  });

  it("opens beside the pins while there's room for one more column", () => {
    const fit = fitBoard(fits(8), DEFAULT_PINNED, "nurture");
    expect(fit.columns).toEqual(DEFAULT_PINNED);
    expect(fit.folded).toEqual([]);
    expect(fit.open).toBe("nurture");
    expect(columnWidth(fits(8), 8)).toBe(BOARD_COLUMN_MIN);
  });

  it("one pixel under, folds the rightmost pin while it's open, and brings it back when it closes", () => {
    const open = fitBoard(fits(8) - 1, DEFAULT_PINNED, "nurture");
    expect(open.columns).toEqual(DEFAULT_PINNED.slice(0, 6));
    expect(open.folded).toEqual(["meeting_booked"]);
    expect(open.open).toBe("nurture");
    expect(columnWidth(fits(8) - 1, 7)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
    const closed = fitBoard(fits(8) - 1, DEFAULT_PINNED, null);
    expect(closed.columns).toEqual(DEFAULT_PINNED);
    expect(closed.folded).toEqual([]);
  });

  it("at the 1366 px window: opening a parked status folds a third pin; opening a folded pin folds the one before it", () => {
    const parked = fitBoard(1078, DEFAULT_PINNED, "nurture");
    expect(parked.columns).toEqual(["new", "no_answer", "voicemail", "callback_requested"]);
    expect(parked.folded).toEqual(["email_requested", "interested", "meeting_booked"]);
    const folded = fitBoard(1078, DEFAULT_PINNED, "interested");
    expect(folded.open).toBe("interested");
    expect(folded.columns).toEqual(["new", "no_answer", "voicemail", "callback_requested"]);
    // Interested keeps its rail row (open), Email requested folds while it is open.
    expect(folded.folded).toEqual(["email_requested", "interested", "meeting_booked"]);
  });

  it("a pin that fits as a column again is shown in its place and is no longer open", () => {
    expect(fitBoard(fits(7), DEFAULT_PINNED, "meeting_booked")).toMatchObject({ open: null, folded: [], columns: DEFAULT_PINNED });
    expect(fitBoard(BOARD_FULL_WIDTH, [...BOARD_STATUSES], "nurture")).toMatchObject({ open: null, rail: false });
    // Pinned while open: a column if it fits, still open (folded) if it doesn't.
    expect(fitBoard(fits(8), setPinned(DEFAULT_PINNED, "nurture", true), "nurture").open).toBeNull();
    expect(fitBoard(1078, setPinned(DEFAULT_PINNED, "nurture", true), "nurture").open).toBe("nurture");
    // Unpinned while open: parked now, still open.
    expect(fitBoard(1078, setPinned(DEFAULT_PINNED, "interested", false), "interested").open).toBe("interested");
  });

  it("ignores anything that isn't a board status, and still shows the open one on a board with no room", () => {
    expect(fitBoard(fits(7), DEFAULT_PINNED, "do_not_call").open).toBeNull();
    const tiny = fitBoard(fits(1) - 1, DEFAULT_PINNED, "nurture");
    expect(tiny.columns).toEqual([]);
    expect(tiny.open).toBe("nurture");
    const one = fitBoard(fits(1), DEFAULT_PINNED, "nurture");
    expect(one.columns).toEqual([]);
    expect(one.folded).toEqual(DEFAULT_PINNED);
  });
});

describe("the board-width cookie", () => {
  it("reads a whole number of px and ignores anything else", () => {
    expect(BOARD_WIDTH_COOKIE).toBe("board_w");
    expect(parseBoardWidth("1078")).toBe(1078);
    expect(parseBoardWidth("20000")).toBe(20000);
    for (const bad of [undefined, null, "", "0", "-5", "1e3", "1078.5", " 1078", "abc", "20001", "123456"]) {
      expect(parseBoardWidth(bad)).toBeNull();
    }
  });
});

// --- Rule 6: counts and filters ---------------------------------------------------------------

describe("counts and filters (rule 6)", () => {
  it("counts every status, 0 where no lead has it, so an empty parked status still shows", () => {
    const counts = countByStatus([{ status: "new" }, { status: "new" }, { status: "nurture" }]);
    expect(counts.get("new")).toBe(2);
    expect(counts.get("nurture")).toBe(1);
    expect(counts.get("closed_for_now")).toBe(0);
    expect([...counts.keys()].sort()).toEqual([...LEAD_STATUSES].sort());
  });

  it("counts only the leads that match the search and filters", async () => {
    const [org] = await db().insert(organizations).values({ name: "Zephyrine Board Counts Co" }).returning();
    const [other] = await db().insert(organizations).values({ name: "Board Counts Elsewhere" }).returning();
    await db()
      .insert(leads)
      .values([
        { organizationId: org.id, status: "nurture" },
        { organizationId: other.id, status: "nurture" },
        { organizationId: other.id, status: "new" },
      ]);
    session.user = sehar;
    const query = parseLeadQuery({ q: "Zephyrine" });
    const board = await listBoardLeads(query);
    expect(board.rows.map((r) => r.organizationName)).toEqual(["Zephyrine Board Counts Co"]);
    const counts = countByStatus(board.rows);
    expect(counts.get("nurture")).toBe(1);
    expect(counts.get("new")).toBe(0);
    expect(counts.get("closed_for_now")).toBe(0);
    // A live change for a lead outside the search doesn't join the counts (the board's `include`).
    const outside = { ...board.rows[0], id: "elsewhere", organizationName: "Board Counts Elsewhere" };
    expect(matchesQuery(outside, { ...query, statuses: [] }, "2026-12-31")).toBe(false);
  });
});

// --- The board's server HTML ------------------------------------------------------------------

function lead(overrides: Partial<LeadSummary>): LeadSummary {
  return {
    id: "lead-1",
    organizationId: "org-1",
    organizationName: "Harbor Food Pantry",
    industry: null,
    mailingAddress: null,
    website: null,
    personName: null,
    contactRole: null,
    phone: "2125550100",
    workingEmail: null,
    publishedEmailCandidate: null,
    emailAllowed: "unknown",
    workTab: null,
    status: "new",
    nextStep: null,
    dueDate: null,
    agreedTime: null,
    doNotCall: false,
    doNotEmail: false,
    doNotEmailReason: null,
    doNotEmailAt: null,
    outreachBlock: null,
    justcallExportedAt: null,
    assignedRepId: null,
    assignedRepName: "Sehar",
    importBatchId: null,
    version: 1,
    updatedAt: "2026-12-19T15:00:00.000Z",
    ...overrides,
  };
}

/** The board's server HTML; `width` is the board width from the cookie (none: the assumed 1366 px window). */
function renderBoard(pins: LeadStatus[], rows: LeadSummary[], width?: number) {
  return renderToString(
    <LeadStoreProvider store={new LeadStore()}>
      <BoardPinsProvider initialPins={pins}>
        <ColumnsMenu />
        <PipelineBoard leads={rows} query={parseLeadQuery({})} today="2026-12-31" truncated={false} initialWidth={width} />
      </BoardPinsProvider>
    </LeadStoreProvider>,
  );
}

/** The rail's rows in order: status, whether it is a folded pin, and its accessible name. */
function railRowsOf(html: string) {
  return [...html.matchAll(/<button[^>]*data-rail-status="([a-z_]+)"[^>]*>/g)].map((m) => ({
    status: m[1],
    folded: /data-folded=""/.test(m[0]),
    expanded: /aria-expanded="true"/.test(m[0]),
    label: /aria-label="([^"]+)"/.exec(m[0])?.[1],
  }));
}

/** Each section's status and class list, from the HTML. */
function sections(html: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of html.matchAll(/<section[^>]*data-column="([a-z_]+)"[^>]*class="([^"]*)"/g)) out.set(m[1], m[2].split(/\s+/));
  return out;
}

describe("the board's server HTML", () => {
  const rows = [
    lead({ id: "a", status: "new" }),
    lead({ id: "b", status: "nurture", organizationName: "Lakeside Orthodontics" }),
    lead({ id: "c", status: "nurture", organizationName: "Greenfield Auto Body" }),
  ];

  it("on a wide board shows the default pins as columns, the rest in the rail with counts (0 too), and Do not call nowhere", () => {
    const html = renderBoard([...DEFAULT_PINNED], rows, fits(7));
    expect(html).toContain('data-board-columns="7"');
    expect(html).toContain('data-board-folded="0"');
    const byStatus = sections(html);
    // Every status keeps a section, so the phone's list is unchanged; the pinned ones come first (tab order = screen order).
    expect([...byStatus.keys()].sort()).toEqual([...LEAD_STATUSES].sort());
    expect([...byStatus.keys()].slice(0, 7)).toEqual(DEFAULT_PINNED);
    for (const status of DEFAULT_PINNED) expect(byStatus.get(status)).toContain("board:flex");
    for (const status of splitBoard(DEFAULT_PINNED).parked) expect(byStatus.get(status)).toContain("board:hidden");
    expect(byStatus.get("do_not_call")).toContain("board:hidden");
    // The phone's one-column list: the chosen status shows, the rest are hidden, as before.
    expect(byStatus.get("new")).toContain("flex");
    expect(byStatus.get("nurture")).toContain("hidden");
    expect(html).toContain('id="board-column"');

    const rail = railRowsOf(html);
    expect(rail.map((r) => r.status)).toEqual(splitBoard(DEFAULT_PINNED).parked);
    expect(rail.every((r) => !r.folded && !r.expanded)).toBe(true);
    expect(rail.map((r) => r.label)).toEqual([
      "Not connected, 0 leads",
      "Requested more info, 0 leads",
      "Missed meeting, 0 leads",
      "Nurture, 2 leads",
      "Closed for now, 0 leads",
      "Not interested, 0 leads",
    ]);
    expect(html).not.toContain("data-pin-mark");
    expect(html).not.toContain('data-rail-status="do_not_call"');
    expect(html).toMatch(/Columns: (<!-- -->)?7(<!-- -->)? pinned, (<!-- -->)?6(<!-- -->)? parked/);
  });

  it("before measuring (the assumed 1366 px window) folds the two rightmost defaults into the top of the rail, marked, with no list fallback", () => {
    const html = renderBoard([...DEFAULT_PINNED], rows);
    expect(html).toContain('data-board-columns="5"');
    expect(html).toContain('data-board-folded="2"');
    const byStatus = sections(html);
    expect([...byStatus.keys()].slice(0, 5)).toEqual(DEFAULT_PINNED.slice(0, 5));
    for (const status of DEFAULT_PINNED.slice(0, 5)) expect(byStatus.get(status)).toContain("board:flex");
    for (const status of ["interested", "meeting_booked"]) expect(byStatus.get(status)).toContain("board:hidden");
    const rail = railRowsOf(html);
    expect(rail.map((r) => r.status)).toEqual(["interested", "meeting_booked", ...splitBoard(DEFAULT_PINNED).parked]);
    expect(rail.map((r) => r.folded)).toEqual([true, true, false, false, false, false, false, false]);
    expect(rail[0].label).toBe("Interested, 0 leads, pinned, folded to fit the window");
    expect(rail[2].label).toBe("Not connected, 0 leads");
    expect(html).toContain("data-folded-note");
    expect(html).toContain("Pinned, folded here to fit the window.");
    // The Columns control still shows the person's own pins, not the folded view.
    expect(html).toMatch(/Columns: (<!-- -->)?7(<!-- -->)? pinned, (<!-- -->)?6(<!-- -->)? parked/);
    // The 1.2c fallback to the phone list on a computer is gone.
    expect(html).not.toContain("too narrow to show");
    expect(html).not.toContain("data-board-too-narrow");
    expect(html).not.toContain("data-board-min");
  });

  it("starts from the width in the cookie: a 1536 px window folds only Meeting booked", () => {
    const html = renderBoard([...DEFAULT_PINNED], rows, 1536 - 288);
    expect(html).toContain('data-board-columns="6"');
    expect(railRowsOf(html).filter((r) => r.folded).map((r) => r.status)).toEqual(["meeting_booked"]);
  });

  it("follows a person's own pins: a pinned Nurture is a column, an unpinned Voicemail is in the rail", () => {
    const pins = setPinned(setPinned(DEFAULT_PINNED, "nurture", true), "voicemail", false);
    const html = renderBoard(pins, rows, fits(7));
    const byStatus = sections(html);
    expect(byStatus.get("nurture")).toContain("board:flex");
    expect(byStatus.get("voicemail")).toContain("board:hidden");
    expect([...byStatus.keys()].slice(0, 7)).toEqual(splitBoard(pins).pinned);
    expect(html).toContain('data-rail-status="voicemail"');
    expect(html).not.toContain('data-rail-status="nurture"');
  });

  it("with everything pinned there is no rail while all fit, a rail of folded pins when not; with nothing pinned the board says how to get columns", () => {
    const all = renderBoard([...BOARD_STATUSES], rows, BOARD_FULL_WIDTH);
    expect(all).toContain('data-board-columns="13"');
    expect(all).not.toContain("data-rail-status");
    expect(all).not.toContain('aria-label="Parked statuses"');
    const narrower = renderBoard([...BOARD_STATUSES], rows, BOARD_FULL_WIDTH - 1);
    expect(narrower).toContain('aria-label="Parked statuses"');
    expect(railRowsOf(narrower).map((r) => [r.status, r.folded])).toEqual([
      ["closed_for_now", true],
      ["not_interested", true],
    ]);
    const none = renderBoard([], rows);
    expect(none).toContain('data-board-columns="0"');
    expect(none).toContain("No statuses are pinned.");
    expect(railRowsOf(none)).toHaveLength(13);
    expect(railRowsOf(none).some((r) => r.folded)).toBe(false);
  });

  it("lays cards out to wrap in the board's columns, and keeps the phone's card as it was", () => {
    const html = renderBoard([...DEFAULT_PINNED], rows);
    const card = html.slice(html.indexOf('data-lead-card="a"'));
    // Phone: rep and actions on one bottom line (absolute), as before unit 1.2c.
    expect(card).toMatch(/class="absolute bottom-3\.5 left-3 max-w-\[38%\] truncate text-xs text-copy board:static/);
    expect(card).toMatch(/class="absolute right-2 bottom-2 z-10 flex items-center gap-1 board:relative/);
    // Board: in the flow, wrapping.
    expect(card).toMatch(/board:whitespace-normal/);
    expect(card).toMatch(/board:flex-wrap board:justify-end/);
    expect(card).toContain("(212) 555-0100");
    expect(card).toContain("Sehar");
  });
});
