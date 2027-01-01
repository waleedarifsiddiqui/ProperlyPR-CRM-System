import { googleConfig, GoogleApiError, GOOGLE_TIMEOUT_MS, type GoogleConfig } from "./google-api";

/**
 * A small client for the Google Calendar API v3 requests unit 5.6 needs and
 * nothing else (https://developers.google.com/workspace/calendar/api/v3/reference),
 * always on the primary calendar of the company meetings calendar's account
 * (unit 3.19a; Hunza's), with its access token (src/server/calendar-connect.ts):
 *
 * - `freebusy.query` for its busy times (rule 2's free slots);
 * - `events.insert` with `conferenceDataVersion=1` (a Google Meet link,
 *   `conferenceData.createRequest` of type `hangoutsMeet`) and
 *   `sendUpdates=all`: Google itself sends the invite to the guests;
 * - `events.patch` (a new time, `sendUpdates=all`) and `events.delete`
 *   (cancel, `sendUpdates=all` unless the lead may no longer be emailed);
 * - `events.get` (the meetings job reads back changes made in Google
 *   Calendar; 404 and 410 mean the event is gone, which is a cancellation).
 *
 * OAuth (consent, tokens, revoke) is src/server/google-api.ts's. Every request
 * times out after 15 seconds; nothing is retried (an insert that timed out may
 * have created the event). `GOOGLE_API_BASE_URL` points it at the e2e fake
 * (src/app/api/test/google), only where the test routes are on. Tokens are
 * never logged or put in an error message.
 */

export interface CalendarAttendee {
  email: string;
  responseStatus: string | null;
  organizer: boolean;
}

/** An event as the CRM reads it. */
export interface CalendarEvent {
  id: string;
  /** `confirmed`, `tentative` or `cancelled`. */
  status: string;
  /** ISO instants (timed events only; the CRM makes no all-day events). */
  start: string | null;
  end: string | null;
  meetLink: string | null;
  htmlLink: string | null;
  /** RFC 3339, when the event last changed. */
  updated: string | null;
  attendees: CalendarAttendee[];
}

export interface CalendarEventInput {
  summary: string;
  description: string;
  start: string;
  end: string;
  /** IANA zone the times are shown in on Google's side. */
  timeZone: string;
  attendees: string[];
  /** A fresh id per booking, so a retried request can't make two Meet links. */
  requestId: string;
  /**
   * Unit 8.4: the event's own id, chosen by the CRM (Google accepts a client id
   * of 5-1024 base32hex characters, a-v and 0-9). The same id per lead and slot
   * (src/server/meeting-calendar-write.ts), so a request retried after an
   * unclear answer gets 409 from Google instead of making a second event.
   */
  id?: string;
}

export type SendUpdates = "all" | "none";

export interface CalendarClient {
  freeBusy(accessToken: string, input: { timeMin: string; timeMax: string }): Promise<{ start: string; end: string }[]>;
  insertEvent(accessToken: string, input: CalendarEventInput): Promise<CalendarEvent>;
  patchEvent(
    accessToken: string,
    eventId: string,
    input: { start: string; end: string; timeZone: string },
    options: { sendUpdates: SendUpdates },
  ): Promise<CalendarEvent>;
  /** Gone already (404, 410) counts as done. */
  deleteEvent(accessToken: string, eventId: string, options: { sendUpdates: SendUpdates }): Promise<void>;
  /** Null when Google no longer has it (404, 410). */
  getEvent(accessToken: string, eventId: string): Promise<CalendarEvent | null>;
}

function short(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 240 ? `${one.slice(0, 240)}…` : one;
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Google's error answer as a GoogleApiError with a message people can read. */
export function calendarError(status: number, body: Record<string, unknown>): GoogleApiError {
  const error = (body.error && typeof body.error === "object" ? body.error : {}) as Record<string, unknown>;
  const message = typeof error.message === "string" ? short(error.message) : "";
  const details = JSON.stringify(body).toLowerCase();
  if (status === 401) return new GoogleApiError("unauthorized", "Google Calendar didn't accept the CRM's permission.", 401);
  if (status === 403 && /accessnotconfigured|service_disabled|has not been used in project|is disabled/.test(details)) {
    return new GoogleApiError(
      "api_disabled",
      "Google Calendar isn't switched on for the CRM (the Google Calendar API isn't enabled in its Google Cloud project). Ask an admin.",
      403,
    );
  }
  if (status === 403 && /insufficient|scope/.test(details)) {
    return new GoogleApiError("insufficient_scope", "The CRM's permission doesn't cover the company meetings calendar any more. An admin connects it again on Settings.", 403);
  }
  if (status === 429 || (status === 403 && /ratelimit|rate limit|quota|limit exceeded/.test(details))) {
    return new GoogleApiError("rate_limited", "Google Calendar is busy. Try again in a minute.", status);
  }
  if (status === 404 || status === 410) return new GoogleApiError("not_found", "Google Calendar no longer has that event.", status);
  if (status >= 500) return new GoogleApiError("server", "Google Calendar had a problem. Try again in a moment.", status);
  return new GoogleApiError("rejected", `Google Calendar refused: ${message || `HTTP ${status}`}`, status);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function instant(value: unknown): string | null {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = str(v.dateTime);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** An `events` resource as the CRM reads it. */
export function readCalendarEvent(body: Record<string, unknown>, fallbackId = ""): CalendarEvent {
  const conference = (body.conferenceData && typeof body.conferenceData === "object" ? body.conferenceData : {}) as Record<string, unknown>;
  const entry = (Array.isArray(conference.entryPoints) ? conference.entryPoints : []).find(
    (e: unknown) => e && typeof e === "object" && (e as Record<string, unknown>).entryPointType === "video",
  ) as Record<string, unknown> | undefined;
  const attendees = (Array.isArray(body.attendees) ? body.attendees : []).flatMap((a: unknown) => {
    const r = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    const email = str(r.email)?.toLowerCase();
    return email ? [{ email, responseStatus: str(r.responseStatus), organizer: r.organizer === true }] : [];
  });
  return {
    id: str(body.id) ?? fallbackId,
    status: str(body.status) ?? "confirmed",
    start: instant(body.start),
    end: instant(body.end),
    meetLink: str(body.hangoutLink) ?? str(entry?.uri),
    htmlLink: str(body.htmlLink),
    updated: str(body.updated),
    attendees,
  };
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export function createCalendarClient(config: Pick<GoogleConfig, "calendarUrl">, fetchImpl: FetchLike = (i, init) => fetch(i, init)): CalendarClient {
  const base = config.calendarUrl.replace(/\/+$/, "");

  async function call(path: string, accessToken: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(`${base}/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
        cache: "no-store",
        signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new GoogleApiError("timeout", `Google Calendar didn't answer within ${GOOGLE_TIMEOUT_MS / 1000} seconds.`);
      }
      throw new GoogleApiError("network", "Google Calendar couldn't be reached. Check the connection and try again.");
    }
  }

  async function json(path: string, accessToken: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await call(path, accessToken, init);
    const body = await readBody(response);
    if (!response.ok) throw calendarError(response.status, body);
    return body;
  }

  const eventPath = (eventId: string, query: URLSearchParams) => {
    const q = query.toString();
    return `calendars/primary/events/${encodeURIComponent(eventId)}${q ? `?${q}` : ""}`;
  };

  return {
    async freeBusy(accessToken, { timeMin, timeMax }) {
      const body = await json("freeBusy", accessToken, {
        method: "POST",
        body: JSON.stringify({ timeMin, timeMax, items: [{ id: "primary" }] }),
      });
      const calendars = (body.calendars && typeof body.calendars === "object" ? body.calendars : {}) as Record<string, unknown>;
      const primary = (calendars.primary && typeof calendars.primary === "object" ? calendars.primary : {}) as Record<string, unknown>;
      const errors = Array.isArray(primary.errors) ? primary.errors : [];
      if (errors.length) throw new GoogleApiError("rejected", "Google Calendar couldn't say when you're busy. Try again in a moment.");
      return (Array.isArray(primary.busy) ? primary.busy : []).flatMap((b: unknown) => {
        const r = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
        const start = str(r.start);
        const end = str(r.end);
        return start && end ? [{ start, end }] : [];
      });
    },

    async insertEvent(accessToken, input) {
      const query = new URLSearchParams({ conferenceDataVersion: "1", sendUpdates: "all" });
      const body = await json(`calendars/primary/events?${query.toString()}`, accessToken, {
        method: "POST",
        body: JSON.stringify({
          // Unit 8.4: the CRM's deterministic event id (see `CalendarEventInput.id`).
          ...(input.id ? { id: input.id } : {}),
          summary: input.summary,
          description: input.description,
          start: { dateTime: input.start, timeZone: input.timeZone },
          end: { dateTime: input.end, timeZone: input.timeZone },
          attendees: input.attendees.map((email) => ({ email })),
          conferenceData: { createRequest: { requestId: input.requestId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
          guestsCanModify: false,
          reminders: { useDefault: true },
        }),
      });
      const event = readCalendarEvent(body);
      if (!event.id) throw new GoogleApiError("server", "Google Calendar's answer had no event id.");
      return event;
    },

    async patchEvent(accessToken, eventId, input, { sendUpdates }) {
      const body = await json(eventPath(eventId, new URLSearchParams({ sendUpdates, conferenceDataVersion: "1" })), accessToken, {
        method: "PATCH",
        body: JSON.stringify({
          start: { dateTime: input.start, timeZone: input.timeZone },
          end: { dateTime: input.end, timeZone: input.timeZone },
        }),
      });
      return readCalendarEvent(body, eventId);
    },

    async deleteEvent(accessToken, eventId, { sendUpdates }) {
      const response = await call(eventPath(eventId, new URLSearchParams({ sendUpdates })), accessToken, { method: "DELETE" });
      if (response.ok || response.status === 404 || response.status === 410) return;
      throw calendarError(response.status, await readBody(response));
    },

    async getEvent(accessToken, eventId) {
      const response = await call(eventPath(eventId, new URLSearchParams()), accessToken, { method: "GET" });
      if (response.status === 404 || response.status === 410) return null;
      const body = await readBody(response);
      if (!response.ok) throw calendarError(response.status, body);
      return readCalendarEvent(body, eventId);
    },
  };
}

type Factory = () => CalendarClient | null;

function fromEnv(): CalendarClient | null {
  const config = googleConfig();
  return config ? createCalendarClient(config) : null;
}

let factory: Factory = fromEnv;

/** For unit tests: the Calendar client to use (null puts the environment's back). */
export function setCalendarClientForTests(next: Factory | null): void {
  factory = next ?? fromEnv;
}

/** The Calendar client this server uses; null when the OAuth client isn't set up. */
export function currentCalendarClient(): CalendarClient | null {
  return factory();
}
