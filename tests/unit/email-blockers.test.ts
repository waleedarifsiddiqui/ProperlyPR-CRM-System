import { describe, expect, it } from "vitest";
import {
  blockedStepNote,
  deriveEmailBlock,
  emailBlockerCodes,
  noteNamesSendControl,
  promiseOfTemplate,
  promiseOfTrack,
  type EmailBlockLead,
  type EmailSystem,
} from "@/lib/email-blockers";
import { trackStep } from "@/lib/follow-up";
import { dueAction, dueBlocker, dueBlockerText } from "@/lib/sales-inbox";

/**
 * Unit 8.3 (docs/done/rep-workflow-fixes.md section 3): the one derivation of
 * a blocked email's explanation and allowed actions (src/lib/email-blockers.ts).
 * Pure: the order, the words, who resolves each blocker and which correction
 * each viewer is offered. The database and the real refusals are in
 * tests/unit/blocked-emails.test.ts.
 */

/** The default test clock (Working rules): January 1, 2027, 11:50 AM ET. */
const NOW = new Date("2027-01-01T16:50:00Z");

const permitted: EmailBlockLead = {
  canEdit: true,
  doNotCall: false,
  outreachBlock: null,
  doNotEmail: false,
  emailAllowed: "yes",
  workingEmail: "maria@example.org",
  publishedEmailCandidate: null,
};

const rep: EmailSystem = { sender: "connected", calendar: "connected", viewer: { admin: false, sharedSender: false } };
const admin: EmailSystem = { ...rep, viewer: { admin: true, sharedSender: false } };
const hunza: EmailSystem = { ...rep, viewer: { admin: true, sharedSender: true } };

describe("the order: the strongest restriction first (rep-workflow-fixes.md 3)", () => {
  it("3A's lead: Email allowed No leads, the unconfirmed published address follows; nothing to send", () => {
    const block = deriveEmailBlock({
      lead: { ...permitted, emailAllowed: "no", workingEmail: null, publishedEmailCandidate: "info@example.org" },
      promise: "missed_meeting_email",
      now: NOW,
      system: rep,
    });
    expect(block.blockers.map((b) => b.code)).toEqual(["email_not_allowed", "published_only"]);
    expect(block.primary?.text).toBe("Email allowed is No on this lead, so the email can't go.");
    expect(block.primary?.resolver).toMatch(/^Only the lead's rep or an admin can change it, in the lead's details, and only if the contact agreed\./);
    expect(block.primary?.resolver).toContain("Adding or confirming an address doesn't change it.");
    expect(block.primary?.fix).toEqual({ kind: "edit_permission", label: "Review Email allowed" });
    expect(block.blockers[1]).toMatchObject({ text: "Only a published address (info@example.org), not confirmed.", fix: { kind: "confirm_address" } });
    // No send is offered while the permission is No, whatever else is repaired.
    expect(block.action).toBe("none");
    expect(block.instruction).toBe(
      "Email allowed is No on this lead, so the email can't go. Only the lead's rep or an admin can change it, in the lead's details, and only if the contact agreed. Adding or confirming an address doesn't change it. Also: Only a published address (info@example.org), not confirmed.",
    );
  });

  it("every blocker at once comes in the server's order", () => {
    const codes = emailBlockerCodes({
      lead: { canEdit: false, doNotCall: true, outreachBlock: "do_not_call", doNotEmail: true, emailAllowed: "no", workingEmail: " ", publishedEmailCandidate: null },
      promise: "invitation",
      appointmentAt: "2027-01-01T16:00:00Z",
      now: NOW,
      system: { ...rep, calendar: "not_connected" },
    });
    expect(codes).toEqual(["other_rep", "contact_stop", "do_not_email", "email_not_allowed", "meeting_started", "no_email", "calendar"]);
  });

  it("adding an address never grants permission: with the address repaired the permission still blocks", () => {
    const before = deriveEmailBlock({ lead: { ...permitted, emailAllowed: "no", workingEmail: null, publishedEmailCandidate: "info@example.org" }, promise: "request", now: NOW, system: rep });
    const after = deriveEmailBlock({ lead: { ...permitted, emailAllowed: "no", workingEmail: "info@example.org", publishedEmailCandidate: "info@example.org" }, promise: "request", now: NOW, system: rep });
    expect(before.primary?.code).toBe("email_not_allowed");
    expect(after.blockers.map((b) => b.code)).toEqual(["email_not_allowed"]);
    expect(after.action).toBe("none");
  });

  it("Email allowed Not known yet is allowed, as the server allows it", () => {
    const block = deriveEmailBlock({ lead: { ...permitted, emailAllowed: "unknown" }, promise: "request", now: NOW, system: rep });
    expect(block).toMatchObject({ blockers: [], primary: null, action: "compose", instruction: null });
  });
});

describe("the one next action", () => {
  it("Compose for an eligible request, Prepare invite for an eligible meeting", () => {
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: rep }).action).toBe("compose");
    expect(deriveEmailBlock({ lead: permitted, promise: "missed_meeting_email", now: NOW, system: rep }).action).toBe("compose");
    expect(deriveEmailBlock({ lead: permitted, promise: "invitation", appointmentAt: "2027-01-01T20:30:00Z", now: NOW, system: rep }).action).toBe("prepare_invite");
  });

  it("Verify outcome or Reschedule once the meeting's time has passed (at the start, not a second later)", () => {
    const at = (iso: string) => deriveEmailBlock({ lead: permitted, promise: "invitation", appointmentAt: "2027-01-01T16:50:00Z", now: new Date(iso), system: rep }).action;
    expect(at("2027-01-01T16:49:59Z")).toBe("prepare_invite");
    expect(at("2027-01-01T16:50:00Z")).toBe("verify_or_reschedule");
    expect(at("2027-01-01T16:50:01Z")).toBe("verify_or_reschedule");
  });

  it("a started meeting behind an email-only restriction still offers Verify outcome / Reschedule (they send nothing); a contact stop doesn't", () => {
    const started = { promise: "invitation" as const, appointmentAt: "2027-01-01T16:00:00Z", now: NOW, system: rep };
    expect(deriveEmailBlock({ ...started, lead: { ...permitted, emailAllowed: "no" } })).toMatchObject({
      action: "verify_or_reschedule",
      primary: { code: "email_not_allowed" },
    });
    expect(deriveEmailBlock({ ...started, lead: { ...permitted, doNotEmail: true } }).action).toBe("verify_or_reschedule");
    expect(deriveEmailBlock({ ...started, lead: { ...permitted, doNotCall: true, outreachBlock: "do_not_call" } }).action).toBe("none");
    expect(deriveEmailBlock({ ...started, lead: { ...permitted, canEdit: false } }).action).toBe("none");
  });

  it("a screen that couldn't read the sender and calendar stops waiting: the send is offered and the server decides", () => {
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, systemUnavailable: true })).toMatchObject({ action: "compose", systemRead: false });
  });

  it("Add email / Confirm this address when only the address is missing", () => {
    expect(deriveEmailBlock({ lead: { ...permitted, workingEmail: null }, promise: "request", now: NOW, system: rep }).action).toBe("add_email");
    expect(deriveEmailBlock({ lead: { ...permitted, workingEmail: null, publishedEmailCandidate: "a@b.org" }, promise: "invitation", now: NOW, system: rep }).action).toBe("confirm_address");
  });

  it("an email waits for the shared mailbox, an invite for the company calendar (and neither for the other)", () => {
    const noSender = { ...rep, sender: "not_connected" as const };
    const noCalendar = { ...rep, calendar: "reconnect" as const };
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: noSender })).toMatchObject({ action: "none", primary: { code: "sender" } });
    expect(deriveEmailBlock({ lead: permitted, promise: "invitation", appointmentAt: "2027-01-02T16:00:00Z", now: NOW, system: noSender }).action).toBe("prepare_invite");
    expect(deriveEmailBlock({ lead: permitted, promise: "invitation", appointmentAt: "2027-01-02T16:00:00Z", now: NOW, system: noCalendar })).toMatchObject({
      action: "none",
      primary: { code: "calendar", text: "The company calendar needs connecting again, so the invite can't go." },
    });
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: noCalendar }).action).toBe("compose");
  });

  it("with the system not read yet, only the lead's own blockers are listed and no send is offered yet", () => {
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW })).toMatchObject({ blockers: [], action: "none", systemRead: false });
    expect(deriveEmailBlock({ lead: { ...permitted, workingEmail: null }, promise: "request", now: NOW }).action).toBe("add_email");
    expect(deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: rep })).toMatchObject({ action: "compose", systemRead: true });
  });
});

describe("who can resolve each blocker, and which correction each viewer gets", () => {
  it("a contact stop: do not call is an admin's (Do Not Call); a paused lead points at its Review item", () => {
    const dnc = { ...permitted, doNotCall: true, outreachBlock: "do_not_call" as const };
    expect(deriveEmailBlock({ lead: dnc, promise: "request", now: NOW, system: rep }).primary).toMatchObject({
      code: "contact_stop",
      resolver: "Only an admin can clear it, on Do Not Call.",
      fix: null,
    });
    expect(deriveEmailBlock({ lead: dnc, promise: "request", now: NOW, system: admin }).primary?.fix).toEqual({
      kind: "clear_do_not_call",
      label: "Open Do Not Call",
      href: "/do-not-call",
    });
    const paused = { ...permitted, outreachBlock: "dnc_phone_review" as const };
    expect(deriveEmailBlock({ lead: paused, promise: "request", now: NOW, system: rep }).primary).toMatchObject({
      code: "contact_stop",
      fix: { kind: "resolve_review", href: "/review?reason=dnc_phone" },
    });
  });

  it("do not email: only an admin clears it", () => {
    const lead = { ...permitted, doNotEmail: true };
    expect(deriveEmailBlock({ lead, promise: "request", now: NOW, system: rep }).primary?.fix).toBeNull();
    expect(deriveEmailBlock({ lead, promise: "request", now: NOW, system: admin }).primary?.fix).toEqual({ kind: "clear_do_not_email", label: "Clear do not email" });
    expect(deriveEmailBlock({ lead, promise: "invitation", now: NOW, system: rep }).primary?.text).toBe(
      "Contact stop: do not email (they unsubscribed), so the invite, which is an email, can't go.",
    );
  });

  it("another rep's lead: no correction from here, and no repair of its address either", () => {
    const block = deriveEmailBlock({ lead: { ...permitted, canEdit: false, workingEmail: null }, promise: "request", now: NOW, system: admin });
    expect(block.blockers.map((b) => [b.code, b.fix])).toEqual([
      ["other_rep", null],
      ["no_email", null],
    ]);
  });

  it("the shared mailbox is connected only by its owner; the calendar by an admin", () => {
    const sender = (system: EmailSystem) => deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: { ...system, sender: "not_connected" } }).primary;
    expect(sender(rep)).toMatchObject({ resolver: "Only Hunza Khan, signed in as hunza.k@properlypr.com, can connect it, on Settings.", fix: null });
    expect(sender(admin)?.fix).toBeNull();
    expect(sender(hunza)?.fix).toEqual({ kind: "connect_sender", label: "Connect the shared mailbox", href: "/settings#mailbox-card" });
    const calendar = (system: EmailSystem) =>
      deriveEmailBlock({ lead: permitted, promise: "invitation", appointmentAt: "2027-01-02T16:00:00Z", now: NOW, system: { ...system, calendar: "not_connected" } }).primary;
    expect(calendar(rep)?.fix).toBeNull();
    expect(calendar(admin)?.fix).toEqual({ kind: "connect_calendar", label: "Connect the company calendar", href: "/settings#calendar-card" });
  });

  it("Google not set up at all is nobody's button", () => {
    const block = deriveEmailBlock({ lead: permitted, promise: "request", now: NOW, system: { ...hunza, sender: "not_configured" } });
    expect(block.primary).toMatchObject({ code: "sender", fix: null, text: "Google isn't set up on this server, so no email can go from the CRM." });
  });
});

describe("the promise of a step", () => {
  it("from its track, and from the template its task carries (they agree for every email step)", () => {
    expect(promiseOfTrack("meeting", 0)).toBe("invitation");
    expect(promiseOfTrack("meeting", 1)).toBe("meeting_email");
    expect(promiseOfTrack("missed_meeting", 1)).toBe("missed_meeting_email");
    expect(promiseOfTrack("nurture", 0)).toBe("nurture");
    expect(promiseOfTrack("email", 0)).toBe("request");
    for (const [kind, steps] of [
      ["email", 4],
      ["meeting", 3],
      ["missed_meeting", 5],
    ] as const) {
      for (let i = 0; i < steps; i++) {
        const step = trackStep(kind, null, i);
        if (step?.templateKey) expect(promiseOfTemplate(step.templateKey)).toBe(promiseOfTrack(kind, i));
      }
    }
    expect(promiseOfTemplate("follow_up.nurture.30")).toBe("nurture");
  });
});

describe("a blocked step's note no longer points at a control that isn't there", () => {
  it("drops 'Use Write email', 'Prepare invite' and 'Sending it …', keeps what the step is for", () => {
    const missed = trackStep("missed_meeting", null, 1)!;
    expect(noteNamesSendControl(missed.note)).toBe(true);
    const shown = blockedStepNote(missed.note);
    expect(shown).not.toMatch(/Write email|Prepare invite|Sending it/);
    expect(shown).toBe("Email them to find a new time for the meeting. It can't go from here yet: see why below.");

    const invite = trackStep("meeting", null, 0)!;
    const inviteShown = blockedStepNote(invite.note);
    expect(inviteShown).not.toMatch(/Prepare invite|Sending it/);
    expect(inviteShown).toMatch(/^They agreed a meeting\. It is due by the meeting's start at the latest/);
  });

  it("a step that can be completed by hand keeps saying so; a note with no box under it says why instead of 'see why below'", () => {
    // The meeting-day call-and-email step (the one email step that may be completed by hand).
    const meetingDay = [0, 1, 2, 3, 4].map((i) => trackStep("meeting", null, i)).find((s) => s?.note.includes("or complete it by hand"))!;
    expect(meetingDay.action).toBe("call_email");
    const shown = blockedStepNote(meetingDay.note);
    expect(shown).not.toMatch(/Write email|Sending it/);
    expect(shown).toContain("You can still complete it by hand.");
    expect(shown.endsWith("It can't go from here yet: see why below.")).toBe(true);

    const missed = trackStep("missed_meeting", null, 1)!;
    const why = "Now another rep's lead, so nothing can be sent from here. Only the lead's rep or an admin can work it.";
    expect(blockedStepNote(missed.note, why)).toBe(`Email them to find a new time for the meeting. ${why}`);
  });

  it("a parenthesis about Write email goes, the sentence stays", () => {
    const nurture = trackStep("nurture", null, 0)!;
    const shown = blockedStepNote(nurture.note);
    expect(shown).toMatch(/^They talked to us but aren't ready\. Call and email to check in\./);
    expect(shown).not.toContain("Write email");
    // It no longer says to send from the step, which can't send; logging the call or completing by hand still can.
    expect(shown).not.toContain("send the email from this step");
    expect(shown).toContain("Log the call's outcome or complete it by hand; the next check-in follows.");
  });
});

describe("Emails due's helpers read the same derivation", () => {
  it("dueBlocker, dueAction and dueBlockerText agree with deriveEmailBlock", () => {
    const lead = { ...permitted, emailAllowed: "no" as const, workingEmail: null, publishedEmailCandidate: "info@example.org", canEdit: true };
    const block = deriveEmailBlock({ lead, promise: "missed_meeting_email", now: NOW });
    expect(dueBlocker(lead, "missed_meeting_email", null, NOW)).toBe(block.primary?.code);
    expect(dueAction("missed_meeting_email", dueBlocker(lead, "missed_meeting_email", null, NOW))).toBe(block.action);
    expect(dueBlockerText("email_not_allowed", lead, "missed_meeting_email")).toBe(`${block.primary?.text} ${block.primary?.resolver}`);
    // Every code has words, a started meeting included (Emails due's server-side `blocked`).
    expect(dueBlockerText("meeting_started", lead, "invitation")).toBe(
      "The meeting has started and no invite went out, so none can go now. Verify how it went, or reschedule. Nothing is logged as a no-show unless you log it.",
    );
  });
});
