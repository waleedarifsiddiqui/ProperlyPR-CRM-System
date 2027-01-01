import { LEAD_STATUSES, type LeadStatus } from "./status-values";

/**
 * The pipeline board's computer layout (units 1.2c and 1.2d,
 * docs/done/board-layout.md). Pure data and maths, safe to import from client
 * components and the server.
 *
 * - Statuses are pinned (a full column) or parked (a row in the "Parked" rail
 *   on the right). Each person chooses their own pins; `null` in the database
 *   means "the defaults", so a person who never changed them follows any
 *   later change to the defaults.
 * - Do not call is never on the computer board (rule 2), pinned or parked.
 * - The columns share the board's width, each at least `BOARD_COLUMN_MIN` px
 *   (rule 1). When the board is too narrow for every pin, the rightmost pins
 *   fold into the rail until the rest fit (`fitBoard`); opening a status from
 *   the rail folds one more pin while it is open (rule 3). Folding is only
 *   what one screen shows: the person's pins are never changed by it.
 */

/**
 * Left to right on the board, in the order docs/done/board-layout.md rule 2
 * lists them (the approved mockup's order): the pinned defaults first, then the
 * parked ones as the rail lists them. Do not call is left out. Unit 4.1b: Won
 * comes after Meeting booked and before the parked statuses.
 */
export const BOARD_STATUSES: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "interested",
  "meeting_booked",
  "won",
  "not_connected",
  // Unit 3.18 / R08: Requested more info is retired (migration 0040), so it has no column.
  "missed_meeting",
  "nurture",
  "closed_for_now",
  "not_interested",
];

/**
 * Rule 2's default pins. Everything else on the board starts parked. Unit
 * 4.1b: Won is pinned by default too (shown, not parked), the last pin; a
 * narrow window folds it into the rail first, as rule 1 folds any rightmost
 * pin. A person who saved their own pins keeps them: Won is in their rail
 * until they pin it.
 */
export const DEFAULT_PINNED: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "interested",
  "meeting_booked",
  "won",
];

/** Narrowest a column may be (rule 1). */
export const BOARD_COLUMN_MIN = 160;
/** Space between columns, and between the last column and the rail. */
export const BOARD_GAP = 8;
/** The Parked rail's width. */
export const BOARD_RAIL_WIDTH = 184;

const ON_BOARD = new Set<LeadStatus>(BOARD_STATUSES);

export function isBoardStatus(value: unknown): value is LeadStatus {
  return typeof value === "string" && ON_BOARD.has(value as LeadStatus);
}

/** Pins in board order, each once, board statuses only. */
function inBoardOrder(statuses: Iterable<LeadStatus>): LeadStatus[] {
  const chosen = new Set(statuses);
  return BOARD_STATUSES.filter((s) => chosen.has(s));
}

export type PinsParse = { ok: true; pins: LeadStatus[] } | { ok: false; error: string };

/**
 * A person's pins as sent by the Columns control: a list of board statuses.
 * Repeats are dropped and the order is the board's. Do not call, unknown
 * values or anything that isn't a list of strings is refused.
 */
export function parseBoardPins(input: unknown): PinsParse {
  if (!Array.isArray(input) || input.length > LEAD_STATUSES.length * 2) {
    return { ok: false, error: "Choose which statuses to pin from the list." };
  }
  for (const value of input) {
    if (value === "do_not_call") return { ok: false, error: "Do not call isn't on the board, so it can't be pinned." };
    if (!isBoardStatus(value)) return { ok: false, error: "That isn't a status on the board." };
  }
  return { ok: true, pins: inBoardOrder(input as LeadStatus[]) };
}

/**
 * What the board shows for a stored value: the defaults for `null` (never
 * changed, or reset), otherwise the stored pins in board order. Values that
 * are no longer board statuses are ignored rather than breaking the board.
 */
export function pinsFromStored(stored: readonly string[] | null | undefined): LeadStatus[] {
  if (stored == null) return [...DEFAULT_PINNED];
  return inBoardOrder(stored.filter(isBoardStatus));
}

/** True when these pins are the defaults (the Columns control's "Reset to default" has nothing to do). */
export function isDefaultPins(pins: readonly LeadStatus[]): boolean {
  const ordered = inBoardOrder(pins);
  return ordered.length === DEFAULT_PINNED.length && ordered.every((s, i) => s === DEFAULT_PINNED[i]);
}

/** The board split into its pinned columns and its parked rail, both in board order. */
export function splitBoard(pins: readonly LeadStatus[]): { pinned: LeadStatus[]; parked: LeadStatus[] } {
  const pinned = inBoardOrder(pins);
  const set = new Set(pinned);
  return { pinned, parked: BOARD_STATUSES.filter((s) => !set.has(s)) };
}

/** Pins with one status pinned or unpinned. */
export function setPinned(pins: readonly LeadStatus[], status: LeadStatus, pinned: boolean): LeadStatus[] {
  if (!isBoardStatus(status)) return inBoardOrder(pins);
  const next = new Set(pins);
  if (pinned) next.add(status);
  else next.delete(status);
  return inBoardOrder(next);
}

/** The width every status needs as a column with no rail: all 13 at 160 px and the gaps between them. */
export const BOARD_FULL_WIDTH = BOARD_STATUSES.length * BOARD_COLUMN_MIN + (BOARD_STATUSES.length - 1) * BOARD_GAP;

/**
 * The board's width assumed before the browser has measured it (the server
 * HTML on a first visit): a 1366 px laptop window less the 15rem sidebar and
 * the page's 24 px padding on each side. The board corrects it as soon as it
 * has hydrated, before the hydrated board is painted.
 */
export const BOARD_ASSUMED_WIDTH = 1366 - 240 - 2 * 24;

/**
 * How many columns, each at least `BOARD_COLUMN_MIN` px, fit beside the rail
 * on a board this many CSS px wide: n columns take n × (160 + 8) px plus the
 * 184 px rail.
 */
export function boardColumnRoom(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.max(0, Math.floor((width - BOARD_RAIL_WIDTH) / (BOARD_COLUMN_MIN + BOARD_GAP)));
}

/** True when two board widths give the same split for any pins (so the board needn't render again). */
export function sameBoardFit(a: number, b: number): boolean {
  return boardColumnRoom(a) === boardColumnRoom(b) && (a >= BOARD_FULL_WIDTH) === (b >= BOARD_FULL_WIDTH);
}

/** What one screen shows: columns, the rail's rows and the open status, all in board order. */
export interface BoardFit {
  /** Pinned statuses shown as columns (the open one is not among them). */
  columns: LeadStatus[];
  /** Pinned statuses folded into the rail because the board is too narrow (the open one too, when it is a pin). */
  folded: LeadStatus[];
  /** Statuses the person hasn't pinned. */
  parked: LeadStatus[];
  /** The status open as a column beside the rail, or null. */
  open: LeadStatus | null;
  /** Whether the Parked rail shows. */
  rail: boolean;
}

/**
 * The board's split for a measured width (rules 1 and 3): every pin a column
 * while they all fit at 160 px or more; otherwise the rightmost pins fold into
 * the rail until the rest fit. With a status open from the rail, one more pin
 * folds while it is open, so the open column never squeezes a column under
 * 160 px. The pins themselves are never changed.
 *
 * - Every board status pinned and room for them all with no rail: no rail, nothing open.
 * - `open` may be a parked status or a folded pin. A pin that fits as an
 *   ordinary column (the window got wider) is shown in its place and is no
 *   longer open. Anything else (not on the board) is ignored.
 * - On a board too narrow for even one column the open status still shows,
 *   squeezed, rather than nothing; at `lg` and up with the sidebar the board is
 *   at least 736 px, room for three.
 */
export function fitBoard(width: number, pins: readonly LeadStatus[], open: LeadStatus | null = null): BoardFit {
  const { pinned, parked } = splitBoard(pins);
  if (parked.length === 0 && width >= BOARD_FULL_WIDTH) {
    return { columns: pinned, folded: [], parked, open: null, rail: false };
  }
  const room = boardColumnRoom(width);
  let opened = open !== null && isBoardStatus(open) ? open : null;
  if (opened !== null && pinned.indexOf(opened) !== -1 && pinned.indexOf(opened) < room) opened = null;
  const others = opened === null ? pinned : pinned.filter((s) => s !== opened);
  const columns = others.slice(0, Math.max(0, opened === null ? room : room - 1));
  const shown = new Set(columns);
  return { columns, folded: pinned.filter((s) => !shown.has(s)), parked, open: opened, rail: true };
}

/**
 * The status open beside the rail after a click on a rail row (rule 3): a
 * closed row opens (closing any other, one at a time); the open row closes.
 * `rail` is the statuses with a rail row (folded pins and parked statuses);
 * any other status has no row, so nothing changes.
 */
export function toggleOpenParked(open: LeadStatus | null, clicked: LeadStatus, rail: readonly LeadStatus[]): LeadStatus | null {
  if (!rail.includes(clicked)) return open;
  return open === clicked ? null : clicked;
}

/** The cookie that keeps the board's last measured width, so the next full load's server HTML is already split right. */
export const BOARD_WIDTH_COOKIE = "board_w";

/** The board width from the cookie, or null when it is missing or not a plausible width in whole CSS px. */
export function parseBoardWidth(value: string | undefined | null): number | null {
  if (value == null || !/^\d{1,5}$/.test(value)) return null;
  const width = Number(value);
  return width > 0 && width <= 20000 ? width : null;
}

/**
 * Leads per status, for the column heads, the rail and the phone's list
 * (rule 6). Every status is there, at 0 when no lead has it, so a parked
 * status with no leads still shows a count. Counts what it is given: the
 * board passes the leads that match the search and filters.
 */
export function countByStatus(leads: readonly { status: LeadStatus }[]): Map<LeadStatus, number> {
  const counts = new Map<LeadStatus, number>(LEAD_STATUSES.map((s) => [s, 0]));
  for (const lead of leads) counts.set(lead.status, (counts.get(lead.status) ?? 0) + 1);
  return counts;
}
