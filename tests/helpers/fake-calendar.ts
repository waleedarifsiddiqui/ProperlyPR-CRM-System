import type { Database } from "@/db/client";
import { CALENDAR_SCOPES, CALENDAR_EVENTS_SCOPE, CALENDAR_FREEBUSY_SCOPE } from "@/lib/meetings";
import type { CurrentUser } from "@/server/auth";
import { finishCalendarConnect, startCalendarConnect } from "@/server/calendar-connect";
import {
  createFakeCalendar,
  FAKE_API_DISABLED_BODY,
  fakeDeleteEvent,
  fakeEventIdTaken,
  fakeFreeBusy,
  fakeGetEvent,
  fakeInsertEvent,
  fakePatchEvent,
  takeReadFault,
  takeWriteFault,
  type FakeCalendar,
} from "@/server/fake-google-calendar";
import { GoogleApiError } from "@/server/google-api";
import { calendarError, readCalendarEvent, type CalendarClient } from "@/server/google-calendar";
import type { FakeGoogle } from "./fake-google";

/**
 * An in-memory Google Calendar for unit tests (unit 5.6): the
 * `CalendarClient` interface over src/server/fake-google-calendar.ts, one
 * pretend primary calendar per account, with the account taken from the fake
 * Google's access tokens (so a revoked or expired token gets 401, and a grant
 * without the Calendar scopes gets 403, as Google answers). Records every call.
 *
 * - `calendar(email)`: that person's pretend calendar (events, busy time, the
 *   emails Google would have sent, `notices`).
 * - `disableApi(true)`: every call answers 403 accessNotConfigured.
 * - `failNext(error)`: the next call throws it.
 */
export interface FakeCalendarApi extends CalendarClient {
  calls: { method: string; args: unknown[] }[];
  calendar(email: string): FakeCalendar;
  disableApi(disabled: boolean): void;
  failNext(error: GoogleApiError): void;
}

export function createFakeCalendarApi(google: FakeGoogle): FakeCalendarApi {
  const calendars = new Map<string, FakeCalendar>();
  const failures: GoogleApiError[] = [];
  let disabled = false;
  const calendarOf = (email: string) => {
    const key = email.toLowerCase();
    let cal = calendars.get(key);
    if (!cal) {
      cal = createFakeCalendar(key);
      calendars.set(key, cal);
    }
    return cal;
  };
  const owner = (method: string, token: string, args: unknown[], scope: string): FakeCalendar => {
    api.calls.push({ method, args });
    const failure = failures.shift();
    if (failure) throw failure;
    const account = google.accountOf(token);
    if (!account) throw calendarError(401, { error: { code: 401, message: "Invalid Credentials" } });
    if (disabled) throw calendarError(403, FAKE_API_DISABLED_BODY);
    if (!account.scopes.includes(scope)) {
      throw calendarError(403, { error: { code: 403, message: "Request had insufficient authentication scopes.", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
    }
    return calendarOf(account.email);
  };
  const api: FakeCalendarApi = {
    calls: [],
    calendar: calendarOf,
    disableApi(value) {
      disabled = value;
    },
    failNext(error) {
      failures.push(error);
    },
    async freeBusy(token, input) {
      const cal = owner("freeBusy", token, [input], CALENDAR_FREEBUSY_SCOPE);
      return fakeFreeBusy(cal, input).calendars.primary.busy;
    },
    async insertEvent(token, input) {
      const cal = owner("insertEvent", token, [input], CALENDAR_EVENTS_SCOPE);
      // Unit 8.4: a client-chosen id that is taken already is Google's 409.
      if (fakeEventIdTaken(cal, input.id)) throw calendarError(409, { error: { code: 409, message: "The requested identifier already exists." } });
      const event = fakeInsertEvent(
        cal,
        {
          ...(input.id ? { id: input.id } : {}),
          summary: input.summary,
          description: input.description,
          start: { dateTime: input.start, timeZone: input.timeZone },
          end: { dateTime: input.end, timeZone: input.timeZone },
          attendees: input.attendees.map((email) => ({ email })),
          conferenceData: { createRequest: { requestId: input.requestId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
        },
        { sendUpdates: "all", conferenceDataVersion: "1" },
      );
      if (!event) throw calendarError(400, { error: { code: 400, message: "Bad Request" } });
      // Unit 8.4: the event is made, but the answer is lost (`fakeFaults(cal).afterWrite`).
      const fault = takeWriteFault(cal);
      if (fault === "timeout") throw new GoogleApiError("timeout", "Google Calendar didn't answer within 15 seconds.");
      if (fault !== null) throw calendarError(fault, { error: { code: fault, message: "Backend Error" } });
      return readCalendarEvent(event as unknown as Record<string, unknown>);
    },
    async patchEvent(token, eventId, input, { sendUpdates }) {
      const cal = owner("patchEvent", token, [eventId, input, sendUpdates], CALENDAR_EVENTS_SCOPE);
      const event = fakePatchEvent(cal, eventId, { start: { dateTime: input.start }, end: { dateTime: input.end } }, sendUpdates);
      if (!event) throw calendarError(404, { error: { code: 404, message: "Not Found" } });
      return readCalendarEvent(event as unknown as Record<string, unknown>, eventId);
    },
    async deleteEvent(token, eventId, { sendUpdates }) {
      const cal = owner("deleteEvent", token, [eventId, sendUpdates], CALENDAR_EVENTS_SCOPE);
      fakeDeleteEvent(cal, eventId, sendUpdates);
    },
    async getEvent(token, eventId) {
      const cal = owner("getEvent", token, [eventId], CALENDAR_EVENTS_SCOPE);
      // Unit 8.4: a read the test made fail.
      if (takeReadFault(cal)) throw calendarError(503, { error: { code: 503, message: "Backend Error" } });
      const event = fakeGetEvent(cal, eventId);
      return event ? readCalendarEvent(event as unknown as Record<string, unknown>, eventId) : null;
    },
  };
  return api;
}

/** The connect trip as the browser would make it, for `user`, with Google's consent given by `as` (default: their own account). */
export async function connectCalendar(
  db: Database,
  google: FakeGoogle,
  calendar: CalendarClient,
  user: CurrentUser,
  consent: Parameters<FakeGoogle["consent"]>[1] & { as?: string; noCalendarScope?: boolean; deny?: boolean } = {},
) {
  const started = startCalendarConnect(user, { returnTo: "/settings", baseUrl: "https://crm.example.com" }, { client: google });
  if (!started.ok) return { redirectTo: started.redirectTo, result: started.result };
  const state = new URL(started.url).searchParams.get("state")!;
  if (consent.deny) {
    return finishCalendarConnect(
      { user, sealed: started.cookie, query: new URLSearchParams({ state, error: "access_denied" }) },
      { client: google, calendar, db },
    );
  }
  const code = google.consent(consent.as ?? user.email, {
    ...consent,
    extraScopes: consent.noCalendarScope ? [] : [...CALENDAR_SCOPES, ...(consent.extraScopes ?? [])],
  });
  return finishCalendarConnect({ user, sealed: started.cookie, query: new URLSearchParams({ state, code }) }, { client: google, calendar, db });
}
