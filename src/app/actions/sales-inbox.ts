"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { markInboxEmailRead, markInboxEmailUnread } from "@/server/sales-inbox";

/**
 * Server Actions for the Sales inbox (unit 5.1; done rule
 * docs/done/inbox-templates.md 2). Thin wrappers: the server functions run
 * `requireUser()` and only touch the signed-in person's own read marks, for
 * emails in their own inbox. Each refreshes the page, so the list's unread
 * state and count follow.
 */

async function run(work: () => Promise<void>, failed: string): Promise<ActionResult<null>> {
  try {
    await work();
    refresh();
    return { ok: true, data: null };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Sales inbox action failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: failed };
  }
}

/** The person opened this email in the inbox: read, for them only. */
export async function markInboxEmailReadAction(emailId: string): Promise<ActionResult<null>> {
  return run(() => markInboxEmailRead(emailId), "Couldn't mark the email as read. Check your connection.");
}

/** "Mark unread": unread again, for the person who pressed it only. */
export async function markInboxEmailUnreadAction(emailId: string): Promise<ActionResult<null>> {
  return run(() => markInboxEmailUnread(emailId), "Couldn't mark the email as unread. Check your connection.");
}
