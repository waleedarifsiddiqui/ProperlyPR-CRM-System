"use server";

import { unstable_rethrow } from "next/navigation";
import type { ClickToCallResult } from "@/lib/click-to-call";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { startJustCallCall } from "@/server/click-to-call";

/**
 * "Call" on the record, the slide-over and Today's Next up (unit 2.6). A thin
 * wrapper: the server function runs `requireUser()`, the visibility check and
 * the outreach guard under the lead's lock (do-not-call and paused leads are
 * refused, done rules 2 and 5) before it returns JustCall's links, so calling
 * this directly can't get round them.
 *
 * No `refresh()` here: the browser opens JustCall as soon as this answers (a
 * phone only lets a page open an app shortly after the tap), and refreshes the
 * page itself afterwards.
 */
export async function startJustCallCallAction(
  leadId: string,
  /** Unit 3.10: the contact picked (default: the primary, the lead's working phone). */
  contactId?: string | null,
): Promise<ActionResult<ClickToCallResult>> {
  try {
    return { ok: true, data: await startJustCallCall(leadId, contactId ? { contactId } : {}) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Click-to-call failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The call didn't start. Check your connection and try again." };
  }
}
