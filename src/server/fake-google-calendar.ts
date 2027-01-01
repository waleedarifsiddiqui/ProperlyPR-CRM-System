import { randomBytes } from "node:crypto";

/**
 * A pretend Google Calendar, for tests only (unit 5.6), in the shapes the
 * Calendar API v3 answers with, as far as the CRM reads them. The unit
 * tests' fake (tests/helpers/fake-calendar.ts) and the end-to-end tests' fake
 * Google (src/app/api/test/google/[...path]/route.ts, "not found" in a
 * production build) both keep each person's primary calendar in one of
 * these. Pure: no I/O.
 *
 * How it behaves like Google:
 * - `freeBusy` answers the busy ranges inside the window: the person's own
 *   events (not cancelled, not transparent) plus busy time a test added;
 * - `insert` with `conferenceDataVersion=1` and a `hangoutsMeet` create
 *   request adds a Meet link; the organizer is the calendar's owner;
 * - `delete` marks the event cancelled (a later `get` returns it with
 *   `status: "cancelled"`, as Google does for a while); `purge` forgets it
 *   (then `get` is a 404);
 * - every change stamps `updated`;
 * - `sendUpdates=all` records the emails Google would send (`notices`:
 *   invite, update, cancel, with who to), `none` records nothing, so tests
 *   can check that nobody who may not be emailed got one.
 * And as the person would in Google Calendar: `move` (a new time),
 * `cancelInGoogle`, `respond` (a guest's answer), `addBusy`.
 */

export interface FakeAttendee {
  email: string;
  responseStatus: string;
  organizer?: boolean;
}

export interface FakeEventJson {
  kind: "calendar#event";
  id: string;
  status: string;
  summary: string;
  description: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  attendees: FakeAttendee[];
  organizer: { email: string; self: boolean };
  hangoutLink?: string;
  conferenceData?: { entryPoints: { entryPointType: string; uri: string }[]; conferenceSolution: { key: { type: string } } };
  htmlLink: string;
  created: string;
  updated: string;
  transparency?: string;
}

export interface FakeNotice {
  kind: "invite" | "update" | "cancel";
  eventId: string;
  to: string[];
  at: string;
}

export interface FakeCalendar {
  email: string;
  events: FakeEventJson[];
  busy: { start: string; end: string }[];
  notices: FakeNotice[];
  /** Bumped on every change, so `updated` always moves forward even within one millisecond. */
  clock: number;
  /**
   * Unit 8.4: faults a test asks for (`fakeFaults`). `afterWrite`: the next
   * inserts make the event, then answer with this instead of the event (a
   * timeout, or an HTTP status such as 503), as when Google's answer is lost.
   * `reads`: that many following reads of an event fail with 503.
   */
  faults?: { afterWrite: ("timeout" | number)[]; reads: number };
}

const id = () => randomBytes(10).toString("hex");

/** Unit 8.4: an event id a client may choose, as Google accepts it (5-1024 characters of base32hex: a-v, 0-9). */
export function isClientEventId(value: unknown): value is string {
  return typeof value === "string" && /^[a-v0-9]{5,1024}$/.test(value);
}

/** Unit 8.4: an event already has this id (Google answers 409 to an insert with it, even after a delete). */
export function fakeEventIdTaken(cal: FakeCalendar, eventId: unknown): boolean {
  return isClientEventId(eventId) && cal.events.some((e) => e.id === eventId);
}

/** Unit 8.4: the test's faults on this calendar (created empty). */
export function fakeFaults(cal: FakeCalendar): { afterWrite: ("timeout" | number)[]; reads: number } {
  cal.faults ??= { afterWrite: [], reads: 0 };
  return cal.faults;
}

/** Unit 8.4: the fault to answer an insert with after making the event, if the test asked for one. */
export function takeWriteFault(cal: FakeCalendar): "timeout" | number | null {
  return cal.faults?.afterWrite.shift() ?? null;
}

/** Unit 8.4: whether this read of an event fails (the test asked for failing reads). */
export function takeReadFault(cal: FakeCalendar): boolean {
  if (!cal.faults || cal.faults.reads <= 0) return false;
  cal.faults.reads -= 1;
  return true;
}

export function createFakeCalendar(email: string): FakeCalendar {
  return { email: email.toLowerCase(), events: [], busy: [], notices: [], clock: 0 };
}

function stamp(cal: FakeCalendar): string {
  cal.clock += 1;
  return new Date(Date.now() + cal.clock).toISOString();
}

function notify(cal: FakeCalendar, kind: FakeNotice["kind"], event: FakeEventJson, sendUpdates: string | null) {
  if (sendUpdates !== "all") return;
  const to = event.attendees.filter((a) => !a.organizer).map((a) => a.email);
  if (to.length) cal.notices.push({ kind, eventId: event.id, to, at: new Date().toISOString() });
}

function dateTimeOf(value: unknown): { dateTime: string; timeZone: string } | null {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof v.dateTime !== "string" || !Number.isFinite(Date.parse(v.dateTime))) return null;
  return { dateTime: new Date(Date.parse(v.dateTime)).toISOString(), timeZone: typeof v.timeZone === "string" ? v.timeZone : "UTC" };
}

export function fakeFreeBusy(cal: FakeCalendar, input: { timeMin: string; timeMax: string }) {
  const min = Date.parse(input.timeMin);
  const max = Date.parse(input.timeMax);
  const ranges = [
    ...cal.busy,
    ...cal.events
      .filter((e) => e.status !== "cancelled" && e.transparency !== "transparent")
      .filter((e) => !e.attendees.some((a) => a.email === cal.email && a.responseStatus === "declined"))
      .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime })),
  ]
    .filter((r) => Date.parse(r.end) > min && Date.parse(r.start) < max)
    .sort((a, b) => a.start.localeCompare(b.start));
  return { kind: "calendar#freeBusy", timeMin: input.timeMin, timeMax: input.timeMax, calendars: { primary: { busy: ranges } } };
}

/** `events.insert`; null when the body has no usable times. */
export function fakeInsertEvent(
  cal: FakeCalendar,
  body: Record<string, unknown>,
  query: { sendUpdates: string | null; conferenceDataVersion: string | null },
): FakeEventJson | null {
  const start = dateTimeOf(body.start);
  const end = dateTimeOf(body.end);
  if (!start || !end || Date.parse(end.dateTime) <= Date.parse(start.dateTime)) return null;
  // Unit 8.4: the client's own id when it gives a valid one (the caller checks `fakeEventIdTaken` first: 409).
  const eventId = isClientEventId(body.id) ? body.id : id();
  const at = stamp(cal);
  const guests = (Array.isArray(body.attendees) ? body.attendees : []).flatMap((a: unknown) => {
    const email = a && typeof a === "object" ? (a as Record<string, unknown>).email : null;
    return typeof email === "string" && email ? [{ email: email.toLowerCase(), responseStatus: "needsAction" }] : [];
  });
  const conference = (body.conferenceData && typeof body.conferenceData === "object" ? body.conferenceData : {}) as Record<string, unknown>;
  const wantsMeet = query.conferenceDataVersion === "1" && Boolean(conference.createRequest);
  const meet = `https://meet.google.com/${id().slice(0, 3)}-${id().slice(0, 4)}-${id().slice(0, 3)}`;
  const event: FakeEventJson = {
    kind: "calendar#event",
    id: eventId,
    status: "confirmed",
    summary: typeof body.summary === "string" ? body.summary : "",
    description: typeof body.description === "string" ? body.description : "",
    start,
    end,
    attendees: [{ email: cal.email, responseStatus: "accepted", organizer: true }, ...guests],
    organizer: { email: cal.email, self: true },
    ...(wantsMeet
      ? {
          hangoutLink: meet,
          conferenceData: { entryPoints: [{ entryPointType: "video", uri: meet }], conferenceSolution: { key: { type: "hangoutsMeet" } } },
        }
      : {}),
    htmlLink: `https://calendar.google.com/calendar/event?eid=${eventId}`,
    created: at,
    updated: at,
  };
  cal.events.push(event);
  notify(cal, "invite", event, query.sendUpdates);
  return event;
}

export function fakeGetEvent(cal: FakeCalendar, eventId: string): FakeEventJson | null {
  return cal.events.find((e) => e.id === eventId) ?? null;
}

/** `events.patch` of the times; null when there's no such event (404). */
export function fakePatchEvent(cal: FakeCalendar, eventId: string, body: Record<string, unknown>, sendUpdates: string | null): FakeEventJson | null {
  const event = fakeGetEvent(cal, eventId);
  if (!event) return null;
  const start = dateTimeOf(body.start);
  const end = dateTimeOf(body.end);
  if (start) event.start = start;
  if (end) event.end = end;
  event.updated = stamp(cal);
  notify(cal, "update", event, sendUpdates);
  return event;
}

/** `events.delete`: "gone" when it doesn't exist or was already deleted (Google answers 410). */
export function fakeDeleteEvent(cal: FakeCalendar, eventId: string, sendUpdates: string | null): "deleted" | "gone" {
  const event = fakeGetEvent(cal, eventId);
  if (!event || event.status === "cancelled") return "gone";
  event.status = "cancelled";
  event.updated = stamp(cal);
  notify(cal, "cancel", event, sendUpdates);
  return "deleted";
}

/** The person moved the event in Google Calendar (Google tells the guests). */
export function fakeMoveEvent(cal: FakeCalendar, eventId: string, start: string, end: string): boolean {
  return Boolean(fakePatchEvent(cal, eventId, { start: { dateTime: start }, end: { dateTime: end } }, "all"));
}

/** The person deleted the event in Google Calendar (Google tells the guests). */
export function fakeCancelInGoogle(cal: FakeCalendar, eventId: string): boolean {
  return fakeDeleteEvent(cal, eventId, "all") === "deleted";
}

/** Google forgot the event altogether (a later `get` is a 404). */
export function fakePurgeEvent(cal: FakeCalendar, eventId: string): boolean {
  const before = cal.events.length;
  cal.events = cal.events.filter((e) => e.id !== eventId);
  return cal.events.length < before;
}

/** A guest answered the invite. */
export function fakeRespond(cal: FakeCalendar, eventId: string, email: string, responseStatus: string): boolean {
  const event = fakeGetEvent(cal, eventId);
  const attendee = event?.attendees.find((a) => a.email === email.toLowerCase());
  if (!event || !attendee) return false;
  attendee.responseStatus = responseStatus;
  event.updated = stamp(cal);
  return true;
}

/** Busy time from something else on the person's calendar. */
export function fakeAddBusy(cal: FakeCalendar, start: string, end: string): void {
  cal.busy.push({ start: new Date(Date.parse(start)).toISOString(), end: new Date(Date.parse(end)).toISOString() });
}

/** Google's 403 when the Calendar API isn't enabled for the project. */
export const FAKE_API_DISABLED_BODY = {
  error: {
    code: 403,
    message:
      "Google Calendar API has not been used in project 000000000000 before or it is disabled. Enable it by visiting the Google Cloud console then retry.",
    status: "PERMISSION_DENIED",
    errors: [{ reason: "accessNotConfigured", domain: "usageLimits" }],
  },
};
