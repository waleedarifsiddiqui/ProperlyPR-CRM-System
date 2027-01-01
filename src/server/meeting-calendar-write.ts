import { createHash } from "node:crypto";
import { ConflictError } from "./errors";
import { GoogleApiError } from "./google-api";
import type { CalendarClient, CalendarEvent, CalendarEventInput } from "./google-calendar";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4: "Reconcile uncertain
 * provider results before retrying a write. Confirm a booking only from
 * evidence tied to the correct meeting and slot."; check 4C).
 *
 * Every meeting the CRM creates on the company calendar gets an event id the
 * CRM chooses, the same for the same lead and slot (`calendarEventIdFor`):
 * Google refuses a second insert with an id it has seen (409), so a request
 * retried after an unclear answer (a timeout, a dropped connection, a 5xx)
 * can never make a second event or send a second invitation. The first
 * attempt's id is tried first; a cancelled event under it (a meeting booked
 * at that time and cancelled) moves on to the next attempt's id.
 *
 * `createOrAdoptEvent`:
 * - inserts the event under the id; Google's answer is the evidence;
 * - on 409, reads the event back and adopts it when it is live and at
 *   exactly the slot's start (the id already ties it to the lead and slot);
 * - on an unclear answer, reads it back at once: there and right, adopted;
 *   definitely not there (404), the original error stands (nothing was made,
 *   a retry is safe); the read failing too leaves the result unknown, thrown
 *   as `CalendarUncertainError` (the caller notes it: Needs verification);
 * - when the caller knows an earlier write for this slot was left uncertain
 *   (`reconcileFirst`), it reads the id before writing anything.
 */

/** How many ids per lead and slot (a meeting at that time booked and cancelled, then booked again). */
export const MAX_EVENT_ATTEMPTS = 5;

/** The event id for a lead's slot: "ppcrm" and 40 hex characters (base32hex, as Google accepts a client id). */
export function calendarEventIdFor(leadId: string, start: Date, attempt = 0): string {
  return `ppcrm${createHash("sha256").update(`${leadId}|${start.toISOString()}|${attempt}`).digest("hex").slice(0, 40)}`;
}

/** Whether `eventId` is one of the ids this lead and slot may have had. */
export function isEventIdFor(eventId: string, leadId: string, start: Date): boolean {
  for (let attempt = 0; attempt < MAX_EVENT_ATTEMPTS; attempt++) if (calendarEventIdFor(leadId, start, attempt) === eventId) return true;
  return false;
}

export const CALENDAR_UNCERTAIN_MESSAGE =
  "Google Calendar didn't confirm whether the meeting and its invite were made. The meeting needs verification: nothing will be sent twice. Check again in a moment.";

/** A create request for the slot got no clear answer and reading it back failed too. */
export class CalendarUncertainError extends ConflictError {
  constructor(
    readonly eventId: string,
    readonly reason: string,
  ) {
    super(CALENDAR_UNCERTAIN_MESSAGE);
    this.name = "CalendarUncertainError";
  }
}

/** An answer that doesn't say whether Google made the event. */
export function isUnclearAnswer(error: unknown): error is GoogleApiError {
  return error instanceof GoogleApiError && (error.kind === "timeout" || error.kind === "network" || error.kind === "server");
}

function isIdTaken(error: unknown): boolean {
  return error instanceof GoogleApiError && error.status === 409;
}

/** The evidence: the event is live and at exactly the slot's start. */
export function eventMatchesSlot(event: CalendarEvent, start: Date): boolean {
  return event.status !== "cancelled" && event.start !== null && Date.parse(event.start) === start.getTime();
}

export interface CreateOrAdoptResult {
  event: CalendarEvent;
  /** The event was there already (made by an earlier request whose answer was lost): nothing new was sent. */
  adopted: boolean;
  eventId: string;
  /** An earlier uncertain write was checked and found absent (the caller notes it reconciled). */
  foundAbsent: boolean;
}

export async function createOrAdoptEvent(
  calendar: CalendarClient,
  token: string,
  input: Omit<CalendarEventInput, "id">,
  slot: { leadId: string; start: Date; reconcileFirst: boolean },
): Promise<CreateOrAdoptResult> {
  let foundAbsent = false;
  const readBack = async (eventId: string, cause: string): Promise<CalendarEvent | null> => {
    try {
      return await calendar.getEvent(token, eventId);
    } catch (error) {
      if (error instanceof GoogleApiError && (error.kind === "unauthorized" || error.kind === "insufficient_scope")) throw error;
      throw new CalendarUncertainError(eventId, cause);
    }
  };
  for (let attempt = 0; attempt < MAX_EVENT_ATTEMPTS; attempt++) {
    const eventId = calendarEventIdFor(slot.leadId, slot.start, attempt);
    if (slot.reconcileFirst) {
      const found = await readBack(eventId, "reconcile");
      if (found && eventMatchesSlot(found, slot.start)) return { event: found, adopted: true, eventId, foundAbsent };
      if (found) continue;
      foundAbsent = true;
    }
    try {
      const event = await calendar.insertEvent(token, { ...input, id: eventId });
      return { event, adopted: false, eventId, foundAbsent };
    } catch (error) {
      if (isIdTaken(error)) {
        const found = await readBack(eventId, "conflict");
        if (found && eventMatchesSlot(found, slot.start)) return { event: found, adopted: true, eventId, foundAbsent };
        continue;
      }
      if (isUnclearAnswer(error)) {
        const found = await readBack(eventId, error.kind);
        if (found && eventMatchesSlot(found, slot.start)) return { event: found, adopted: true, eventId, foundAbsent };
        // Definitely not made: the original error stands, and a retry (same id) is safe.
        throw error;
      }
      throw error;
    }
  }
  throw new ConflictError("This meeting time was booked and cancelled too many times on the company calendar. Book a different time.");
}
