import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import {
  isAdminOnlyScreen,
  isTourScreen,
  parseToursSeen,
  screensFor,
  stepsFor,
  tourScreenName,
  type TourAnswer,
  type TourScreen,
  type TourSettings,
} from "@/lib/tours";
import { TOURS } from "@/tours";
import { requireUser, type CurrentUser } from "./auth";
import { audit } from "./audit";
import { InvalidInputError } from "./errors";
import { loadGuide } from "./guide";

/**
 * First-run tours (unit 3.35, `docs/done/first-run-tours.md`): the person's
 * own tour state, kept on their `users` row (rule 4), so it follows them to
 * another browser or their phone. `tours_enabled` is the Tours switch;
 * `tours_seen` maps each screen whose tour they finished, skipped or closed
 * to when. Every function starts with `requireUser()` and only reads or
 * changes the caller's own row; nobody can read or change another person's.
 *
 * Audit (platform.md 7): the Tours switch, "Turn off tours" and "Restart
 * tours" are changes to the person's own settings and write a row, as the
 * board's columns do (`settings.tours_changed`, `settings.tours_restarted`).
 * Marking one screen's tour seen is not a change anyone made to the CRM (as
 * the bell's "seen" time isn't) and writes none.
 */

async function readState(userId: string): Promise<{ enabled: boolean; seen: Partial<Record<TourScreen, string>> }> {
  const db = await getDb();
  const [row] = await db
    .select({ enabled: users.toursEnabled, seen: users.toursSeen })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return { enabled: row?.enabled ?? true, seen: parseToursSeen(row?.seen) };
}

function canOpen(user: CurrentUser, screen: TourScreen): boolean {
  return user.role === "admin" || !isAdminOnlyScreen(screen);
}

/**
 * For GET /api/tours: whether this screen's tour should start for the
 * signed-in person now, and if so the steps their role sees (rule 2: reps
 * the rep steps, admins every step) with the Help page the last step links
 * to (rule 7). A rep asking about an admin-only screen gets no tour.
 */
export async function getTourFor(screen: string): Promise<TourAnswer> {
  const user = await requireUser();
  if (!isTourScreen(screen)) throw new InvalidInputError("That screen has no tour.");
  const { enabled, seen } = await readState(user.id);
  const wasSeen = seen[screen] !== undefined;
  if (!enabled || wasSeen || !canOpen(user, screen)) return { enabled, seen: wasSeen, tour: null };
  const tour = TOURS[screen];
  const page = (await loadGuide()).find((p) => p.href === tour.help);
  return {
    enabled,
    seen: false,
    tour: {
      screen,
      name: tourScreenName(screen),
      steps: stepsFor(tour, user.role),
      // The build checks the page exists (src/server/tours-check.ts); the title falls back to the screen's name.
      help: { href: tour.help, title: page?.title ?? `Help: ${tourScreenName(screen)}` },
    },
  };
}

/**
 * The screen's tour is done for this person: finished, skipped, closed with
 * Esc, or left (rule 5). Adds the screen to their seen map in one statement,
 * so two tabs can't lose each other's screens. No audit row (see above).
 * Returns the Tours card's numbers after the change, so an open Settings
 * page can show the new count.
 */
export async function markTourSeen(screen: string): Promise<TourSettings> {
  const user = await requireUser();
  if (!isTourScreen(screen)) throw new InvalidInputError("That screen has no tour.");
  const db = await getDb();
  const at = new Date().toISOString();
  const [row] = await db
    .update(users)
    .set({ toursSeen: sql`coalesce(${users.toursSeen}, '{}'::jsonb) || jsonb_build_object(${screen}::text, ${at}::text)` })
    .where(eq(users.id, user.id))
    .returning({ enabled: users.toursEnabled, seen: users.toursSeen });
  return settingsOf(user, { enabled: row?.enabled ?? true, seen: parseToursSeen(row?.seen) });
}

/** The signed-in person's Tours card on Settings. */
export async function getMyTourSettings(): Promise<TourSettings> {
  const user = await requireUser();
  return settingsOf(user, await readState(user.id));
}

function settingsOf(user: CurrentUser, state: { enabled: boolean; seen: Partial<Record<TourScreen, string>> }): TourSettings {
  const screens = screensFor(user.role);
  return { enabled: state.enabled, seenCount: screens.filter((s) => state.seen[s] !== undefined).length, total: screens.length };
}

/**
 * The Tours switch (rule 3), and "Turn off tours" on a step (`enabled`
 * false, with the screen it was pressed on marked seen). Off stops tours on
 * every screen; on lets each screen not yet seen start its tour again.
 */
export async function setToursEnabled(enabled: unknown, screen?: unknown): Promise<TourSettings> {
  const user = await requireUser();
  if (typeof enabled !== "boolean") throw new InvalidInputError("Choose on or off.");
  if (screen !== undefined && !isTourScreen(screen)) throw new InvalidInputError("That screen has no tour.");
  const db = await getDb();
  const at = new Date().toISOString();
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ enabled: users.toursEnabled }).from(users).where(eq(users.id, user.id)).for("update").limit(1);
    await tx
      .update(users)
      .set({
        toursEnabled: enabled,
        ...(typeof screen === "string"
          ? { toursSeen: sql`coalesce(${users.toursSeen}, '{}'::jsonb) || jsonb_build_object(${screen}::text, ${at}::text)` }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));
    if ((before?.enabled ?? true) !== enabled) {
      await audit(tx, {
        actor: user,
        action: "settings.tours_changed",
        target: selfTarget(user),
        before: { toursEnabled: before?.enabled ?? true },
        after: { toursEnabled: enabled },
        ...(typeof screen === "string" ? { details: { turnedOffOn: screen } } : {}),
      });
    }
  });
  return settingsOf(user, await readState(user.id));
}

/**
 * "Restart tours" (rule 3): forgets every screen the person has seen and
 * turns tours on, so each screen plays its tour again from the start on the
 * next visit.
 */
export async function restartTours(): Promise<TourSettings> {
  const user = await requireUser();
  const db = await getDb();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ enabled: users.toursEnabled, seen: users.toursSeen })
      .from(users)
      .where(eq(users.id, user.id))
      .for("update")
      .limit(1);
    await tx.update(users).set({ toursEnabled: true, toursSeen: {}, updatedAt: new Date() }).where(eq(users.id, user.id));
    await audit(tx, {
      actor: user,
      action: "settings.tours_restarted",
      target: selfTarget(user),
      before: { toursEnabled: before?.enabled ?? true, toursSeen: Object.keys(parseToursSeen(before?.seen)).length },
      after: { toursEnabled: true, toursSeen: 0 },
    });
  });
  return settingsOf(user, await readState(user.id));
}

function selfTarget(user: CurrentUser) {
  return { type: "user" as const, id: user.id, label: user.name?.trim() ? `${user.name.trim()} (${user.email})` : user.email };
}
