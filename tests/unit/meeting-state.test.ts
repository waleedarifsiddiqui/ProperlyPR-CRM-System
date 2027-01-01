import { describe, expect, it } from "vitest";
import { deriveEmailBlock } from "@/lib/email-blockers";
import { inviteDeadlines } from "@/lib/follow-up";
import {
  calendarConfirmationText,
  MEETING_STATE_LABELS,
  meetingHostLine,
  meetingStateOf,
  needsRecovery,
} from "@/lib/meeting-state";
import { easternInstant } from "@/lib/time";

/**
 * Unit 8.4 (docs/done/rep-workflow-fixes.md section 4): the pure derivation
 * every screen labels a meeting with (src/lib/meeting-state.ts). The service,
 * database and worker behaviour is in meeting-calendar-84.test.ts; the rep
 * walkthrough in tests/e2e/rep-workflow/meeting-state-84.spec.ts.
 */

const at = (h: number, m: number) => easternInstant("2027-01-01", h, m);
const SLOT = at(15, 30).toISOString();
const lead = {
  outreachBlock: null,
  doNotCall: false,
  doNotEmail: false,
  emailAllowed: "yes" as const,
  workingEmail: null as string | null,
  publishedEmailCandidate: null as string | null,
  canEdit: true,
};

describe("meetingStateOf: the four labels beside Meeting booked", () => {
  it("uses exactly the four labels the assignment names", () => {
    expect(Object.values(MEETING_STATE_LABELS)).toEqual(["Time agreed · Invite pending", "Confirmed", "Needs verification", "Missed invitation"]);
  });

  it("pending before the start, missed at and after it (a start at exactly now has started)", () => {
    const base = { status: "meeting_booked", agreedTime: SLOT, slot: "none" as const };
    expect(meetingStateOf({ ...base, now: new Date(Date.parse(SLOT) - 1000) })).toBe("invite_pending");
    expect(meetingStateOf({ ...base, now: new Date(SLOT) })).toBe("missed_invitation");
    expect(meetingStateOf({ ...base, now: new Date(Date.parse(SLOT) + 1000) })).toBe("missed_invitation");
  });

  it("confirmed only from the calendar's evidence for that slot; uncertain is Needs verification before and after the start", () => {
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "confirmed", now: at(12, 0) })).toBe("confirmed");
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "confirmed", now: at(16, 0) })).toBe("confirmed");
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "uncertain", now: at(12, 0) })).toBe("needs_verification");
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "uncertain", now: at(16, 0) })).toBe("needs_verification");
  });

  it("no label for another status, no time, a cancelled meeting at that slot or a time left from before", () => {
    expect(meetingStateOf({ status: "interested", agreedTime: SLOT, slot: "none", now: at(12, 0) })).toBeNull();
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: null, slot: "none", now: at(12, 0) })).toBeNull();
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "cancelled", now: at(12, 0) })).toBeNull();
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: "stale", now: at(12, 0) })).toBeNull();
    expect(meetingStateOf({ status: "meeting_booked", agreedTime: SLOT, slot: null, now: at(12, 0) })).toBeNull();
  });

  it("Verify outcome / Reschedule for an unconfirmed meeting whose start has passed, never for a confirmed one", () => {
    expect(needsRecovery("missed_invitation", SLOT, at(15, 31))).toBe(true);
    expect(needsRecovery("needs_verification", SLOT, at(15, 31))).toBe(true);
    expect(needsRecovery("needs_verification", SLOT, at(15, 29))).toBe(false);
    expect(needsRecovery("invite_pending", SLOT, at(15, 29))).toBe(false);
    expect(needsRecovery("confirmed", SLOT, at(15, 31))).toBe(false);
  });
});

describe("4A's blockers come from unit 8.3's one list (deriveEmailBlock), not a second one", () => {
  const system = (calendar: "connected" | "not_connected" | "reconnect", admin = false) => ({
    sender: "connected" as const,
    calendar,
    viewer: { admin, sharedSender: false },
  });
  const blockLead = { ...lead, doNotCall: false };

  it("no working email and no company calendar: both, the address first; a rep gets no calendar link, an admin does", () => {
    const rep = deriveEmailBlock({ lead: blockLead, promise: "invitation", appointmentAt: SLOT, now: at(11, 50), system: system("not_connected") });
    expect(rep.blockers.map((b) => b.code)).toEqual(["no_email", "calendar"]);
    expect(rep.action).toBe("add_email");
    expect(rep.blockers[1].fix).toBeNull();
    const admin = deriveEmailBlock({ lead: blockLead, promise: "invitation", appointmentAt: SLOT, now: at(11, 50), system: system("not_connected", true) });
    expect(admin.blockers[1].fix).toMatchObject({ kind: "connect_calendar" });
  });

  it("a permitted address leaves only the calendar, and no Prepare invite until it is connected", () => {
    const block = deriveEmailBlock({
      lead: { ...blockLead, workingEmail: "ed@example.org" },
      promise: "invitation",
      appointmentAt: SLOT,
      now: at(11, 50),
      system: system("reconnect"),
    });
    expect(block.blockers.map((b) => b.code)).toEqual(["calendar"]);
    expect(block.action).toBe("none");
    const connected = deriveEmailBlock({ lead: { ...blockLead, workingEmail: "ed@example.org" }, promise: "invitation", appointmentAt: SLOT, now: at(11, 50), system: system("connected") });
    expect(connected.action).toBe("prepare_invite");
  });

  it("at the start, Verify outcome / Reschedule (4B's 2:35 PM)", () => {
    const block = deriveEmailBlock({ lead: { ...blockLead, workingEmail: "ed@example.org" }, promise: "invitation", appointmentAt: SLOT, now: new Date(SLOT), system: system("connected") });
    expect(block.action).toBe("verify_or_reschedule");
  });
});

describe("the facts shown apart", () => {
  it("4B's deadlines: agreed at 2:30 PM for 2:35 PM, effective 2:35 PM, policy 2:45 PM", () => {
    const d = inviteDeadlines(at(14, 35), at(14, 30));
    expect(d.effective.toISOString()).toBe(at(14, 35).toISOString());
    expect(d.policy.toISOString()).toBe(at(14, 45).toISOString());
    expect(d.meetingFirst).toBe(true);
  });

  it("a future agreement keeps the normal 15-minute deadline", () => {
    const d = inviteDeadlines(at(15, 30), at(11, 50));
    expect(d.effective.toISOString()).toBe(at(12, 5).toISOString());
    expect(d.meetingFirst).toBe(false);
  });

  it("the configured host and the booking credit", () => {
    expect(meetingHostLine({ hostEmail: "hunza.k@properlypr.com", creditName: "Sehar", ownerName: "Sehar" })).toBe(
      "Host: Hunza Khan (hunza.k@properlypr.com, company calendar) · Booking credit: Sehar",
    );
    expect(meetingHostLine({ hostEmail: null, creditName: "Sehar", ownerName: "Omar" })).toMatch(/Lead's rep: Omar$/);
  });

  it("the calendar confirmation in words", () => {
    expect(calendarConfirmationText("confirmed", at(12, 0), SLOT)).toMatch(/On the company calendar/);
    expect(calendarConfirmationText("uncertain", at(12, 0), SLOT)).toMatch(/Not known/);
    expect(calendarConfirmationText("none", at(12, 0), SLOT)).toMatch(/Not on the calendar yet/);
    expect(calendarConfirmationText("none", at(16, 0), SLOT)).toMatch(/Never put on the calendar/);
  });
});
