import { LEAD_STATUSES, type LeadStatus } from "./status-values";

/**
 * The pipeline board's computer layout (unit 1.2c, docs/done/board-layout.md).
 * Pure data and maths, safe to import from client components and the server.
 *
 * - Statuses are pinned (a full column) or parked (a row in the "Parked" rail
 *   on the right). Each person chooses their own pins; `null` in the database
 *   means "the defaults", so a person who never changed them follows any
 *   later change to the defaults.
 * - Do not call is never on the computer board (rule 2), pinned or parked.
 * - The columns share the board's width. Each needs at least
 *   `BOARD_COLUMN_MIN` px; when the board is narrower than that the window is
 *   treated as a phone (rule 1). Room is kept for one parked status opened
 *   beside the rail, so opening one never pushes a column under the minimum
 *   or switches the board to the phone list under the person's click (rule 3).
 *   `src/app/globals.css` holds the same thresholds as container queries (the
 *   `board:` variant); tests/unit/board-layout.test.ts keeps the two in step.
 */

/**
 * Left to right on the board, in the order docs/done/board-layout.md rule 2
 * lists them (the approved mockup's order): the pinned defaults first, then the
 * parked ones as the rail lists them. Do not call is left out.
 */
export const BOARD_STATUSES: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "interested",
  "meeting_booked",
  "not_connected",
  "requested_more_info",
  "missed_meeting",
  "nurture",
  "closed_for_now",
  "not_interested",
];

/** Rule 2's default pins. Everything else on the board starts parked. */
export const DEFAULT_PINNED: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "callback_requested",
  "email_requested",
  "interested",
  "meeting_booked",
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

/**
 * The narrowest board, in CSS px, that shows these pins as columns: every
 * column at least `BOARD_COLUMN_MIN` wide, the rail, the gaps, and room for
 * one parked status opened beside the rail. Narrower than this, the window is
 * treated as a phone. With every status pinned there is no rail and nothing to
 * open.
 */
export function boardMinWidth(pinnedCount: number): number {
  const pinned = Math.max(0, Math.min(BOARD_STATUSES.length, Math.floor(pinnedCount)));
  if (pinned === BOARD_STATUSES.length) {
    return pinned * BOARD_COLUMN_MIN + (pinned - 1) * BOARD_GAP;
  }
  const columns = pinned + 1; // the pinned ones plus room for one opened from the rail
  return columns * (BOARD_COLUMN_MIN + BOARD_GAP) + BOARD_RAIL_WIDTH;
}

/**
 * The parked status open beside the rail after a click on a rail row (rule 3):
 * a closed row opens (closing any other, one at a time); the open row closes.
 * A status that isn't parked has no rail row, so nothing changes.
 */
export function toggleOpenParked(open: LeadStatus | null, clicked: LeadStatus, pins: readonly LeadStatus[]): LeadStatus | null {
  if (!splitBoard(pins).parked.includes(clicked)) return open;
  return open === clicked ? null : clicked;
}

/** The open parked status once the pins change: closed if it was pinned (it is a column now). */
export function openAfterPinsChange(open: LeadStatus | null, pins: readonly LeadStatus[]): LeadStatus | null {
  return open !== null && splitBoard(pins).parked.includes(open) ? open : null;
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

/** Every threshold the CSS must hold, one per possible number of pins. */
export function allBoardMinWidths(): { pinned: number; minWidth: number }[] {
  return Array.from({ length: BOARD_STATUSES.length + 1 }, (_, pinned) => ({ pinned, minWidth: boardMinWidth(pinned) }));
}
