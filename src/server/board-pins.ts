import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import { parseBoardPins, pinsFromStored } from "@/lib/board-layout";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser } from "./auth";
import { InvalidInputError } from "./errors";

/**
 * A person's pipeline board pins (unit 1.2c, docs/done/board-layout.md rule
 * 5): which statuses are full columns and which are parked in the rail.
 * Stored on the person's own `users` row (`board_pinned_statuses`), so the
 * choice follows them to every device they sign in on. Each function starts
 * with `requireUser()` and only ever reads or writes the caller's own row;
 * there is no way to read or change someone else's pins.
 */

async function storedPins(userId: string): Promise<LeadStatus[]> {
  const db = await getDb();
  const [row] = await db
    .select({ pins: users.boardPinnedStatuses })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return pinsFromStored(row?.pins ?? null);
}

/** The signed-in person's pins, in board order; the defaults until they change them. */
export async function getMyBoardPins(): Promise<LeadStatus[]> {
  const user = await requireUser();
  return storedPins(user.id);
}

/**
 * Saves the signed-in person's pins (the whole list the Columns control
 * shows as pinned). Any board status may be pinned or unpinned, including all
 * or none; Do not call and unknown values are refused.
 */
export async function saveMyBoardPins(input: unknown): Promise<LeadStatus[]> {
  const user = await requireUser();
  const parsed = parseBoardPins(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  await db.update(users).set({ boardPinnedStatuses: parsed.pins, updatedAt: new Date() }).where(eq(users.id, user.id));
  return storedPins(user.id);
}

/** "Reset to default": forget the person's choice, so the board shows the default pins. */
export async function resetMyBoardPins(): Promise<LeadStatus[]> {
  const user = await requireUser();
  const db = await getDb();
  await db.update(users).set({ boardPinnedStatuses: null, updatedAt: new Date() }).where(eq(users.id, user.id));
  return storedPins(user.id);
}
