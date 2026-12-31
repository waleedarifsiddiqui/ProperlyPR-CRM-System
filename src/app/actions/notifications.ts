"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { NotificationSummary } from "@/lib/task-summary";
import { isExpectedError } from "@/server/errors";
import { saveDigestTime } from "@/server/notification-settings";
import { markAllNotificationsRead, markNotificationRead } from "@/server/notifications";
import { getNotificationSummary } from "@/server/task-summary";

/**
 * Server Actions for the bell's notifications (unit 3.2a; done rules
 * `docs/done/notifications.md` 3 and 5). Thin wrappers: the server functions
 * in src/server/notifications.ts run `requireUser()` and only ever touch the
 * signed-in person's own rows. Each returns the bell's new summary for this
 * screen; the person's other screens hear `notification.changed` over the
 * live stream. No page refresh: nothing else on the page changes.
 */

async function run(work: () => Promise<unknown>, failed: string): Promise<ActionResult<NotificationSummary>> {
  try {
    await work();
    return { ok: true, data: await getNotificationSummary() };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Notification action failed", error);
    return { ok: false, error: failed };
  }
}

/** The person opened this notification: it is read, for them only. */
export async function markNotificationReadAction(notificationId: string): Promise<ActionResult<NotificationSummary>> {
  return run(() => markNotificationRead(notificationId), "Couldn't mark the notification as read. Check your connection.");
}

/** "Mark all read": every unread notification of the person's own. */
export async function markAllNotificationsReadAction(): Promise<ActionResult<NotificationSummary>> {
  return run(() => markAllNotificationsRead(), "Couldn't mark your notifications as read. Check your connection.");
}

/**
 * Unit 3.2b (done rule notifications.md 9(b)): Settings → "Daily digest", the
 * time of day (US Eastern) the admin digest of overdue follow-ups goes.
 * `saveDigestTime` runs `requireAdmin()` itself, so a rep calling this is
 * refused. Returns the minutes saved.
 */
export async function saveDigestTimeAction(input: { time: string }): Promise<ActionResult<number>> {
  try {
    const data = await saveDigestTime(input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the digest time failed", error);
    return { ok: false, error: "The time wasn't saved. Check your connection and try again." };
  }
}
