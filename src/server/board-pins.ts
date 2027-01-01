import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import { parseBoardPins, pinsFromStored } from "@/lib/board-layout";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "./auth";
import { audit, auditDiff } from "./audit";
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
  await writePins(user, parsed.pins);
  return storedPins(user.id);
}

/** Unit 6.3: the person's own board columns, with an audit row when they changed. */
async function writePins(user: CurrentUser, pins: LeadStatus[] | null): Promise<void> {
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ pins: users.boardPinnedStatuses }).from(users).where(eq(users.id, user.id)).for("update").limit(1);
    await tx.update(users).set({ boardPinnedStatuses: pins, updatedAt: new Date() }).where(eq(users.id, user.id));
    const changes = auditDiff({ boardPinnedStatuses: before?.pins ?? null }, { boardPinnedStatuses: pins });
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "settings.board_pins_changed",
        target: { type: "user", id: user.id, label: user.name?.trim() ? `${user.name.trim()} (${user.email})` : user.email },
        ...changes,
      });
    }
  });
}

/** "Reset to default": forget the person's choice, so the board shows the default pins. */
export async function resetMyBoardPins(): Promise<LeadStatus[]> {
  const user = await requireUser();
  await writePins(user, null);
  return storedPins(user.id);
}
