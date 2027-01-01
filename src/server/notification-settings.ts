import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { notificationSettings } from "@/db/schema";
import { DEFAULT_DIGEST_MINUTES, parseDigestTime } from "@/lib/notification-digest";
import { requireAdmin } from "./auth";
import { audit, auditDiff } from "./audit";
import { InvalidInputError } from "./errors";
import type { Tx } from "./leads";

/**
 * Unit 3.2b (done rule notifications.md 9(b)): when the admin digest of
 * overdue follow-ups goes, set by admins on Settings ("Daily digest"). One row
 * (`notification_settings`, id 'default'); with none, 9:00 AM ET. The digest
 * job (src/server/notification-jobs.ts) reads it on every run, so a change
 * applies from the next run.
 */

type Reader = Database | Tx;

/** The digest's time of day, minutes after midnight US Eastern. */
export async function loadDigestMinutes(reader: Reader): Promise<number> {
  const [row] = await reader
    .select({ digestMinutes: notificationSettings.digestMinutes })
    .from(notificationSettings)
    .where(eq(notificationSettings.id, "default"))
    .limit(1);
  return row?.digestMinutes ?? DEFAULT_DIGEST_MINUTES;
}

/** Settings' "Daily digest" card (admins). */
export async function getDigestMinutes(): Promise<number> {
  await requireAdmin();
  return loadDigestMinutes(await getDb());
}

/** Saves the digest's time ("HH:MM", US Eastern; admins). Returns the minutes saved. */
export async function saveDigestTime(input: unknown): Promise<number> {
  const user = await requireAdmin();
  const parsed = parseDigestTime(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  const values = { digestMinutes: parsed.minutes, updatedById: user.id, updatedAt: new Date() };
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ digestMinutes: notificationSettings.digestMinutes })
      .from(notificationSettings)
      .where(eq(notificationSettings.id, "default"))
      .for("update")
      .limit(1);
    await tx
      .insert(notificationSettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: notificationSettings.id, set: values });
    // Unit 6.3: minutes after midnight, US Eastern.
    const changes = auditDiff({ digestMinutes: before?.digestMinutes ?? DEFAULT_DIGEST_MINUTES }, { digestMinutes: parsed.minutes });
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "settings.digest_time_changed",
        target: { type: "settings", id: "digest_time", label: "Overdue digest time" },
        ...changes,
      });
    }
  });
  return parsed.minutes;
}
