import { describe, expect, it, vi } from "vitest";
import {
  instantlyEventRule,
  isStopReply,
  listedInstantlyEvents,
  moveStatus,
  replyFirstLine,
  replyOwnText,
  timelineLine,
} from "@/lib/instantly-events";
import { LEAD_STATUSES } from "@/lib/status-values";
import { instantlyDedupeKey, readInstantlyEvent } from "@/server/instantly";

/** Unit 2.7: the event mapping and text helpers (src/lib/instantly-events.ts). */

// src/server/instantly.ts reaches the session module through leads.ts; nothing here signs in.
vi.mock("@/server/auth", () => ({ requireUser: vi.fn(), requireAdmin: vi.fn() }));

describe("the mapping", () => {
  it("maps the documented event names, case-insensitively, and nothing else", () => {
    const types = listedInstantlyEvents().map((e) => e.type);
    for (const t of [
      "email_sent",
      "email_opened",
      "link_clicked",
      "email_link_clicked",
      "reply_received",
      "auto_reply_received",
      "email_bounced",
      "lead_unsubscribed",
      "campaign_completed",
      "lead_interested",
      "lead_not_interested",
      "lead_meeting_booked",
      "lead_meeting_completed",
      "lead_closed",
      "lead_no_show",
      "lead_out_of_office",
      "lead_wrong_person",
      "lead_neutral",
    ]) {
      expect(types).toContain(t);
    }
    expect(instantlyEventRule(" Reply_Received ")?.status).toBe("email_requested");
    expect(instantlyEventRule("lead_interested")?.status).toBe("interested");
    expect(instantlyEventRule("lead_meeting_booked")?.status).toBe("meeting_booked");
    expect(instantlyEventRule("lead_not_interested")?.status).toBe("not_interested");
    expect(instantlyEventRule("lead_unsubscribed")).toMatchObject({ doNotEmail: true, status: null });
    expect(instantlyEventRule("email_bounced")).toMatchObject({ bounce: true, status: null });
    expect(instantlyEventRule("account_error")).toBeNull();
    expect(instantlyEventRule(undefined)).toBeNull();
  });

  it("no rule ever targets New or Do not call", () => {
    for (const { rule } of listedInstantlyEvents()) {
      expect(rule.status).not.toBe("new");
      expect(rule.status).not.toBe("do_not_call");
    }
  });
});

describe("never backwards", () => {
  it("only moves up the ladder, never to New, never from or to Do not call", () => {
    for (const from of LEAD_STATUSES) {
      expect(moveStatus(from, "new")).toBe(false);
      expect(moveStatus(from, "do_not_call")).toBe(false);
      expect(moveStatus("do_not_call", from)).toBe(false);
      expect(moveStatus(from, from)).toBe(false);
      expect(moveStatus(from, null)).toBe(false);
    }
    expect(moveStatus("new", "not_interested")).toBe(true);
    expect(moveStatus("not_interested", "email_requested")).toBe(true);
    expect(moveStatus("email_requested", "interested")).toBe(true);
    expect(moveStatus("interested", "meeting_booked")).toBe(true);
    expect(moveStatus("interested", "email_requested")).toBe(false);
    expect(moveStatus("meeting_booked", "not_interested")).toBe(false);
    expect(moveStatus("requested_more_info", "email_requested")).toBe(false);
  });
});

describe("reply text", () => {
  it("keeps the reply's own words", () => {
    expect(replyOwnText("Yes please\n\nOn Mon, Dec 14 Waleed wrote:\n> Hi")).toBe("Yes please");
    expect(replyOwnText("Sure\n-----Original Message-----\nFrom: x")).toBe("Sure");
    expect(replyOwnText("Sure\nFrom: Waleed <w@x>\nSent: Monday")).toBe("Sure");
    expect(replyFirstLine("\n\n  Thanks, send it over \nBest")).toBe("Thanks, send it over");
  });

  it("recognises a stop reply, and only that", () => {
    for (const yes of [
      "STOP",
      "Stop.",
      "unsubscribe",
      "Please remove me",
      "Remove me from your list!",
      "stop\nJane",
      "Opt out\nThanks, Jane Doe",
      // What phones and mail apps add.
      "stop\n\nSent from my iPhone",
      "stop\r\n\r\nSent from my iPhone\r\n\r\nOn Dec 1, 2026, at 9:00 AM, Bob <b@x.com> wrote:\r\n> hi",
      "Stop\n\nGet Outlook for iOS",
      "Unsubscribe\n\nSent from my Android",
      "Unsubscribe\n\nSent from my Galaxy",
      // A signature block after a blank line.
      "Remove me\n\nJane Doe\nExecutive Director, Red Bank Free Clinic\n123 Main Street, Red Bank, NJ 07701",
      "Stop.\n\nThanks,\nJohn Smith\n(732) 555-0100\nwww.example.org",
      // Other ways of saying it.
      "Please remove me from your mailing list.",
      "Please remove me from this list, thanks",
      "Take me off your email list please",
      "Don't email me",
      "No more emails",
      "Please unsubscribe me from all emails",
      "Do not email me again",
      // Gmail's plain text wraps the quote header over two lines.
      "Stop\n\nOn Mon, Dec 1, 2026 at 9:00 AM Waleed <w@x.com>\nwrote:\n> hi",
      "Stop\n\nOn Mon, Dec 1, 2026 at 9:00 AM Waleed <\nw@x.com> wrote:\n> hi",
      // A one-line signature of parts.
      "Unsubscribe\n\nJane Doe | Executive Director | Red Bank Free Clinic | 123 Main Street, Red Bank, NJ | (732) 555-0100",
    ]) {
      expect(isStopReply(yes), yes).toBe(true);
    }
    for (const no of [
      "Please stop by our office",
      "Don't stop, this is great",
      "stop\nActually, we would love to hear more about pricing for next year",
      "stop\n\nActually, we would love to hear more about pricing for next year and the year after",
      "Stop\n\nCould you call me instead?",
      "Unsubscribe\nwhy do you keep emailing?",
      "Remove the second paragraph and send it again",
      "Interested",
      "",
      null,
      "> stop",
      "Sent from my iPhone",
    ]) {
      expect(isStopReply(no), String(no)).toBe(false);
    }
  });
});

describe("timeline line", () => {
  it("is short, human and names the campaign and step", () => {
    const opened = instantlyEventRule("email_opened")!;
    expect(timelineLine(opened, { subject: "Quick question", campaignName: "Spring", step: 2 })).toBe(
      "Email opened: Quick question\nCampaign: Spring, step 2",
    );
    const bounced = instantlyEventRule("email_bounced")!;
    expect(timelineLine(bounced, { bounceType: "soft", bounceReason: "Mailbox full" })).toBe("Bounced (soft): Mailbox full");
    const reply = instantlyEventRule("reply_received")!;
    expect(timelineLine(reply, { replyText: "Great\n> quoted" })).toBe("Replied: Great");
  });
});

describe("reading a payload", () => {
  it("reads the documented fields and builds a stable repeat key", () => {
    const body = {
      timestamp: "2026-12-20T15:00:00.000Z",
      event_type: "Reply_Received",
      lead_email: "  Pat@Example.org ",
      campaign_id: "c1",
      campaign_name: "Spring",
      step: 2,
      variant: "1",
    };
    const event = readInstantlyEvent(body);
    expect(event).toMatchObject({ eventType: "reply_received", leadEmail: "pat@example.org", campaignId: "c1", step: 2, variant: 1 });
    expect(event.eventAt?.toISOString()).toBe("2026-12-20T15:00:00.000Z");
    const key = instantlyDedupeKey(event, JSON.stringify(body));
    expect(instantlyDedupeKey(readInstantlyEvent({ ...body, campaign_name: "Renamed" }), "other body")).toBe(key);
    expect(instantlyDedupeKey(readInstantlyEvent({ ...body, step: 3 }), "")).not.toBe(key);
    expect(readInstantlyEvent({ lead_email: "not an address" }).leadEmail).toBeNull();
  });
});
