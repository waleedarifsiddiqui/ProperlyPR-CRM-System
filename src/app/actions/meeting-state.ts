"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { GoogleApiError } from "@/server/google-api";
import { verifyMeetingCalendar, type CalendarVerified } from "@/server/meetings";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4): "Check the calendar"
 * on a meeting that needs verification. A thin wrapper: `verifyMeetingCalendar`
 * runs `requireUser()` and checks the person may change the lead.
 */
export async function verifyMeetingCalendarAction(leadId: string): Promise<ActionResult<CalendarVerified>> {
  try {
    const data = await verifyMeetingCalendar(leadId);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error) || error instanceof GoogleApiError) return { ok: false, error: error.message };
    console.error("Checking the meeting on the calendar failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The company calendar couldn't be checked just now. Try again in a moment." };
  }
}
