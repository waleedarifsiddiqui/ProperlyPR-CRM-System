import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { leads, organizations, users } from "@/db/schema";
import { seedDatabase } from "@/db/seed-data";
import {
  allBoardMinWidths,
  BOARD_COLUMN_MIN,
  BOARD_GAP,
  BOARD_RAIL_WIDTH,
  BOARD_STATUSES,
  boardMinWidth,
  countByStatus,
  DEFAULT_PINNED,
  isDefaultPins,
  openAfterPinsChange,
  parseBoardPins,
  pinsFromStored,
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
 * Unit 1.2c, the pipeline board's computer layout (docs/done/board-layout.md):
 *
 * - rule 1: the width maths (each column at least 160 px, the rail, room for
 *   one opened parked status) and the CSS that applies it, kept in step;
 * - rule 2: the default pins and parked statuses, Do not call off the board;
 * - rule 3: opening and closing a parked status, one at a time;
 * - rule 5: per-person pins stored on the person's own row, reset to default;
 * - rule 6: counts from the leads that match the search and filters, a parked
 *   status with no leads still counted;
 * - the board's server HTML: pinned columns, the rail, the phone list kept.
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

describe("the width maths (rule 1)", () => {
  /** Each column's width on a board exactly `width` wide, with `columns` columns beside the rail. */
  const columnWidth = (width: number, columns: number, rail = true) =>
    (width - (rail ? BOARD_RAIL_WIDTH + columns * BOARD_GAP : (columns - 1) * BOARD_GAP)) / columns;

  it("needs room for every pinned column at 160 px, the rail and one opened parked status", () => {
    expect(BOARD_COLUMN_MIN).toBe(160);
    // The seven defaults: 8 columns (7 + one opened) of 160, 8 gaps of 8 and the 184 px rail.
    expect(boardMinWidth(7)).toBe(8 * 160 + 8 * 8 + 184);
    expect(boardMinWidth(0)).toBe(160 + 8 + 184);
    // Everything pinned: no rail, nothing to open.
    expect(boardMinWidth(13)).toBe(13 * 160 + 12 * 8);
  });

  it("at the threshold no column is under 160 px, with or without a parked status open; just under, it's a phone", () => {
    for (let pinned = 0; pinned < 13; pinned++) {
      const min = boardMinWidth(pinned);
      if (pinned > 0) expect(columnWidth(min, pinned)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
      expect(columnWidth(min, pinned + 1)).toBeGreaterThanOrEqual(BOARD_COLUMN_MIN);
      expect(columnWidth(min - 1, pinned + 1)).toBeLessThan(BOARD_COLUMN_MIN);
    }
    expect(columnWidth(boardMinWidth(13), 13, false)).toBe(BOARD_COLUMN_MIN);
  });

  it("is the same list of thresholds the CSS `board:` variant holds, one per number of pins, behind the lg breakpoint", () => {
    const css = readFileSync(path.join(process.cwd(), "src", "app", "globals.css"), "utf8");
    const variant = css.slice(css.indexOf("@custom-variant board"));
    const block = variant.slice(0, variant.indexOf("\n}\n") + 2);
    expect(block).toMatch(/@media \(width >= 64rem\)/);
    const rules = [...block.matchAll(/@container pipeline \(min-width: (\d+)px\) \{ &:where\(\[data-board-min="(\d+)"\] \*\) \{ @slot; \} \}/g)];
    for (const [, query, attribute] of rules) expect(query).toBe(attribute);
    const inCss = rules.map((r) => Number(r[1])).sort((a, b) => a - b);
    const expected = allBoardMinWidths().map((t) => t.minWidth).sort((a, b) => a - b);
    expect(inCss).toEqual(expected);
    expect(new Set(expected).size).toBe(14);
    // Nothing else in the block can widen the variant.
    expect((block.match(/@slot/g) ?? []).length).toBe(14);
  });
});

// --- Rule 3: opening a parked status ----------------------------------------------------------

describe("opening a parked status (rule 3)", () => {
  it("opens a rail row, closes it on a second click, and keeps one open at a time", () => {
    let open: LeadStatus | null = null;
    open = toggleOpenParked(open, "nurture", DEFAULT_PINNED);
    expect(open).toBe("nurture");
    open = toggleOpenParked(open, "closed_for_now", DEFAULT_PINNED);
    expect(open).toBe("closed_for_now");
    open = toggleOpenParked(open, "closed_for_now", DEFAULT_PINNED);
    expect(open).toBeNull();
  });

  it("does nothing for a pinned status (it has no rail row) and closes one that gets pinned", () => {
    expect(toggleOpenParked("nurture", "new", DEFAULT_PINNED)).toBe("nurture");
    expect(openAfterPinsChange("nurture", setPinned(DEFAULT_PINNED, "nurture", true))).toBeNull();
    expect(openAfterPinsChange("nurture", setPinned(DEFAULT_PINNED, "new", false))).toBe("nurture");
    expect(openAfterPinsChange(null, DEFAULT_PINNED)).toBeNull();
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

function renderBoard(pins: LeadStatus[], rows: LeadSummary[]) {
  return renderToString(
    <LeadStoreProvider store={new LeadStore()}>
      <BoardPinsProvider initialPins={pins}>
        <ColumnsMenu />
        <PipelineBoard leads={rows} query={parseLeadQuery({})} today="2026-12-31" truncated={false} />
      </BoardPinsProvider>
    </LeadStoreProvider>,
  );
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

  it("shows the default pins as columns, the rest in the rail with counts (0 too), and Do not call nowhere on the computer board", () => {
    const html = renderBoard([...DEFAULT_PINNED], rows);
    expect(html).toContain(`data-board-min="${boardMinWidth(7)}"`);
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

    const railRows = [...html.matchAll(/data-rail-status="([a-z_]+)"[^>]*aria-expanded="false"[^>]*aria-label="([^"]+)"/g)];
    expect(railRows.map((m) => m[1])).toEqual(splitBoard(DEFAULT_PINNED).parked);
    expect(railRows.map((m) => m[2])).toEqual([
      "Not connected, 0 leads",
      "Requested more info, 0 leads",
      "Missed meeting, 0 leads",
      "Nurture, 2 leads",
      "Closed for now, 0 leads",
      "Not interested, 0 leads",
    ]);
    expect(html).not.toContain('data-rail-status="do_not_call"');
    expect(html).toMatch(/Columns: (<!-- -->)?7(<!-- -->)? pinned, (<!-- -->)?6(<!-- -->)? parked/);
  });

  it("follows a person's own pins: a pinned Nurture is a column, an unpinned Voicemail is in the rail", () => {
    const pins = setPinned(setPinned(DEFAULT_PINNED, "nurture", true), "voicemail", false);
    const html = renderBoard(pins, rows);
    expect(html).toContain(`data-board-min="${boardMinWidth(7)}"`);
    const byStatus = sections(html);
    expect(byStatus.get("nurture")).toContain("board:flex");
    expect(byStatus.get("voicemail")).toContain("board:hidden");
    expect([...byStatus.keys()].slice(0, 7)).toEqual(splitBoard(pins).pinned);
    expect(html).toContain('data-rail-status="voicemail"');
    expect(html).not.toContain('data-rail-status="nurture"');
  });

  it("with everything pinned there is no rail, and with nothing pinned the board says how to get columns", () => {
    const all = renderBoard([...BOARD_STATUSES], rows);
    expect(all).toContain(`data-board-min="${boardMinWidth(13)}"`);
    expect(all).not.toContain("data-rail-status");
    expect(all).not.toContain('aria-label="Parked statuses"');
    const none = renderBoard([], rows);
    expect(none).toContain(`data-board-min="${boardMinWidth(0)}"`);
    expect(none).toContain("No statuses are pinned.");
    expect([...none.matchAll(/data-rail-status="/g)]).toHaveLength(13);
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
