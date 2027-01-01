import type { FollowUpTemplateKey } from "./email-templates";
import type { EmailAllowed } from "./lead-types";
import { DNC_PHONE_REVIEW_HREF, type OutreachBlock } from "./outreach";
import { SHARED_SENDER_EMAIL, SHARED_SENDER_NAME } from "./shared-sender";

/**
 * Unit 8.3 (done rules rep-workflow-fixes.md section 3, "Give blocked emails
 * one accurate explanation and action"): why an owed email or meeting invite
 * can't go now, and what may be done about it, derived ONCE here and read by
 * every screen that shows one: Today, Sales inbox → Emails due, the lead
 * panel (Work and its tasks), Today's tasks and Meetings.
 *
 * The order is the order the server refuses in (src/server/email.ts
 * `sendLeadEmail` and src/server/meetings.ts `sendMeetingInvite`, both
 * through `assertEmailAllowed` in src/server/outreach.ts), so a screen never
 * offers what the server would refuse and never hides what it would allow:
 *
 *   1. another rep's lead (the viewer may not change it);
 *   2. a contact stop: do not call, or outreach paused by a do-not-call phone
 *      match (every channel);
 *   3. do not email (they unsubscribed; only an admin clears it);
 *   4. Email allowed = No (the lead's rep or an admin changes it, only if the
 *      contact agreed);
 *   5. an invitation whose meeting has started (no invite can go now);
 *   6. the address: none, or only a published one nobody confirmed;
 *   7. the way out: the shared mailbox for an email, the company calendar for
 *      an invite.
 *
 * The first is the strongest restriction and leads; the rest are listed
 * after it as additional blockers, each with who can resolve it and the
 * correction the viewer is allowed to make (none when they aren't). Adding
 * or confirming an address never changes the permission: with Email allowed
 * No, a repaired address still leaves the email blocked.
 *
 * "Email allowed" = Not known yet is allowed, as the server allows it
 * (`assertEmailAllowed` refuses only No): no blocker.
 *
 * Pure and safe in the browser. The server wrapper is
 * src/server/email-blockers.ts (the sender and calendar state, the viewer).
 */

/** What the obligation promises: an email request, a meeting invitation, or one of the follow-ups' emails. */
export type EmailPromise = "request" | "invitation" | "meeting_email" | "missed_meeting_email" | "nurture";

/** Why the email or invite can't go now. */
export type EmailBlockerCode =
  | "other_rep"
  | "contact_stop"
  | "do_not_email"
  | "email_not_allowed"
  | "meeting_started"
  | "no_email"
  | "published_only"
  | "sender"
  | "calendar";

/** The restrictions: while one of these leads, nothing is sent whatever else is repaired. */
export const RESTRICTION_CODES: ReadonlySet<EmailBlockerCode> = new Set(["other_rep", "contact_stop", "do_not_email", "email_not_allowed"]);

/**
 * The one next action for the obligation. Add email / Confirm this address
 * (the address is all that is missing), Compose (the step's email: the
 * "Write email" button), Prepare invite (the calendar invite), Verify outcome
 * or Reschedule (the meeting started before its invite), or none (a
 * restriction, or a sender or calendar only someone else can fix).
 */
export type EmailAction = "add_email" | "confirm_address" | "compose" | "prepare_invite" | "verify_or_reschedule" | "none";

/**
 * The correction a blocker points to, offered only to a viewer allowed to
 * make it:
 * - `edit_permission`: Email allowed, in the lead's details (its rep or an admin);
 * - `clear_do_not_email`: "Clear do not email" on the lead (admins);
 * - `clear_do_not_call`: the Do Not Call page (admins);
 * - `resolve_review`: the do-not-call phone item on Review;
 * - `add_email` / `confirm_address`: the address dialog;
 * - `connect_sender`: Settings → the shared mailbox (only its owner connects it);
 * - `connect_calendar`: Settings → the company calendar (admins).
 */
export type EmailFixKind =
  | "edit_permission"
  | "clear_do_not_email"
  | "clear_do_not_call"
  | "resolve_review"
  | "add_email"
  | "confirm_address"
  | "connect_sender"
  | "connect_calendar";

export interface EmailFix {
  kind: EmailFixKind;
  /** The button's or link's words, the same on every screen. */
  label: string;
  /** A page to go to; absent when the correction is on the lead itself (its panel). */
  href?: string;
}

export interface EmailBlocker {
  code: EmailBlockerCode;
  /** What blocks, in words ("Email allowed is No on this lead, so the email can't go."). */
  text: string;
  /** Who can resolve it, and how ("Only the lead's rep or an admin can change it …"). */
  resolver: string;
  /** The correction, when this viewer may make it; null otherwise (the resolver says who can). */
  fix: EmailFix | null;
}

export interface EmailBlock {
  promise: EmailPromise;
  /** Strongest first; empty when the email or invite can go. */
  blockers: EmailBlocker[];
  /** `blockers[0]`, or null. */
  primary: EmailBlocker | null;
  action: EmailAction;
  /**
   * One line saying what to do now, for a step whose saved note points at a
   * control that isn't there ("Use Write email …"); null when nothing blocks.
   */
  instruction: string | null;
  /** Whether the sender, the calendar and the viewer were known (false while a screen is still reading them). */
  systemRead: boolean;
}

/** The shared mailbox (emails) as the server reads it. */
export type SenderState = "connected" | "not_connected" | "not_configured";
/** The company calendar (invites) as the server reads it (`companyCalendarState`). */
export type CalendarState = "connected" | "not_connected" | "reconnect" | "not_configured";

/** What the server knows beyond the lead: the way out and who is looking. */
export interface EmailSystem {
  sender: SenderState;
  calendar: CalendarState;
  viewer: { admin: boolean; sharedSender: boolean };
}

/** The lead's facts the derivation reads (a `LeadSummary`, an Emails due row, a pending slot or a task's lead). */
export interface EmailBlockLead {
  /** The viewer may change the lead (admins any; reps their own and unassigned ones). Absent: yes. */
  canEdit?: boolean;
  doNotCall: boolean;
  outreachBlock: OutreachBlock | null;
  doNotEmail: boolean;
  emailAllowed: EmailAllowed;
  workingEmail: string | null;
  publishedEmailCandidate?: string | null;
}

export interface EmailBlockInput {
  lead: EmailBlockLead;
  promise: EmailPromise;
  /** An invitation's meeting time (ISO): at or after it, no invite can go. */
  appointmentAt?: string | null;
  now: Date;
  /** The sender, the calendar and the viewer; null or absent while unknown (then neither is listed, and no send is offered yet). */
  system?: EmailSystem | null;
  /** The screen couldn't read them (offline, say): the send is offered as the lead allows, and the server decides at dispatch. */
  systemUnavailable?: boolean;
}

/** The promise of a follow-up step, from its track. */
export function promiseOfTrack(trackKind: string | null | undefined, trackStep: number | null | undefined): EmailPromise {
  if (trackKind === "meeting") return trackStep === 0 ? "invitation" : "meeting_email";
  if (trackKind === "missed_meeting") return "missed_meeting_email";
  if (trackKind === "nurture") return "nurture";
  return "request";
}

/** The promise of a follow-up step, from the template its email opens with (tasks carry that, not the track). */
export function promiseOfTemplate(key: FollowUpTemplateKey | null | undefined): EmailPromise {
  if (key === "follow_up.meeting.invite") return "invitation";
  if (key?.startsWith("follow_up.meeting.")) return "meeting_email";
  if (key?.startsWith("follow_up.missed_meeting.")) return "missed_meeting_email";
  if (key?.startsWith("follow_up.nurture.")) return "nurture";
  return "request";
}

const PERMISSION_LABEL = "Review Email allowed";

/** The blocker and its words. `viewer` decides whether the correction is offered. */
function blockerOf(
  code: EmailBlockerCode,
  lead: EmailBlockLead,
  promise: EmailPromise,
  system: EmailSystem | null,
): EmailBlocker {
  const invite = promise === "invitation";
  const what = invite ? "the invite" : "the email";
  const mayEdit = lead.canEdit !== false;
  const admin = system?.viewer.admin ?? false;
  switch (code) {
    case "other_rep":
      return {
        code,
        text: "Now another rep's lead, so nothing can be sent from here.",
        resolver: "Only the lead's rep or an admin can work it.",
        fix: null,
      };
    case "contact_stop":
      return lead.outreachBlock === "dnc_phone_review" && !lead.doNotCall
        ? {
            code,
            text: "Contact stop: outreach is paused (the phone matches a do-not-call lead), so nothing can be sent or called.",
            resolver: "It lifts when the item on Review is resolved.",
            fix: mayEdit ? { kind: "resolve_review", label: "Open the Review item", href: DNC_PHONE_REVIEW_HREF } : null,
          }
        : {
            code,
            text: "Contact stop: the lead is do not call, so nothing can be sent or called.",
            resolver: "Only an admin can clear it, on Do Not Call.",
            fix: admin ? { kind: "clear_do_not_call", label: "Open Do Not Call", href: "/do-not-call" } : null,
          };
    case "do_not_email":
      return {
        code,
        text: `Contact stop: do not email (they unsubscribed), so ${invite ? "the invite, which is an email," : "the email"} can't go.`,
        resolver: "Only an admin can clear it, with Clear do not email on the lead.",
        fix: admin ? { kind: "clear_do_not_email", label: "Clear do not email" } : null,
      };
    case "email_not_allowed":
      return {
        code,
        text: `Email allowed is No on this lead, so ${what} can't go.`,
        resolver:
          "Only the lead's rep or an admin can change it, in the lead's details, and only if the contact agreed. Adding or confirming an address doesn't change it.",
        fix: mayEdit ? { kind: "edit_permission", label: PERMISSION_LABEL } : null,
      };
    case "meeting_started":
      return {
        code,
        text: "The meeting has started and no invite went out, so none can go now.",
        resolver: "Verify how it went, or reschedule. Nothing is logged as a no-show unless you log it.",
        fix: null,
      };
    case "no_email":
      return {
        code,
        text: "No working email.",
        resolver: "The lead's rep or an admin adds the address the contact gave.",
        fix: mayEdit ? { kind: "add_email", label: "Add email" } : null,
      };
    case "published_only":
      return {
        code,
        text: `Only a published address (${lead.publishedEmailCandidate?.trim() ?? ""}), not confirmed.`,
        resolver: "The lead's rep or an admin checks it with the contact and confirms it, or adds the one they gave.",
        fix: mayEdit ? { kind: "confirm_address", label: "Confirm this address" } : null,
      };
    case "sender":
      return system?.sender === "not_configured"
        ? {
            code,
            text: "Google isn't set up on this server, so no email can go from the CRM.",
            resolver: "Whoever runs the CRM sets it up.",
            fix: null,
          }
        : {
            code,
            text: `The shared mailbox (${SHARED_SENDER_EMAIL}) isn't connected, so no email can go from the CRM.`,
            resolver: `Only ${SHARED_SENDER_NAME}, signed in as ${SHARED_SENDER_EMAIL}, can connect it, on Settings.`,
            fix: system?.viewer.sharedSender ? { kind: "connect_sender", label: "Connect the shared mailbox", href: "/settings#mailbox-card" } : null,
          };
    case "calendar":
      return system?.calendar === "not_configured"
        ? {
            code,
            text: "Google isn't set up on this server, so no invite can go from the CRM.",
            resolver: "Whoever runs the CRM sets it up.",
            fix: null,
          }
        : {
            code,
            text:
              system?.calendar === "reconnect"
                ? "The company calendar needs connecting again, so the invite can't go."
                : "The company calendar isn't connected, so the invite can't go.",
            resolver: "An admin connects it on Settings.",
            fix: admin ? { kind: "connect_calendar", label: "Connect the company calendar", href: "/settings#calendar-card" } : null,
          };
  }
}

/** One blocker's words and who resolves it, for a row that already knows its code (Emails due's `blocked`). */
export function emailBlockerWords(code: EmailBlockerCode, lead: EmailBlockLead, promise: EmailPromise, system: EmailSystem | null = null): EmailBlocker {
  return blockerOf(code, lead, promise, system);
}

/** The blockers' codes, strongest first (see the file comment). */
export function emailBlockerCodes({ lead, promise, appointmentAt = null, now, system = null }: EmailBlockInput): EmailBlockerCode[] {
  const codes: EmailBlockerCode[] = [];
  if (lead.canEdit === false) codes.push("other_rep");
  if (lead.doNotCall || lead.outreachBlock) codes.push("contact_stop");
  if (lead.doNotEmail) codes.push("do_not_email");
  if (lead.emailAllowed === "no") codes.push("email_not_allowed");
  if (promise === "invitation" && appointmentAt && new Date(appointmentAt).getTime() <= now.getTime()) codes.push("meeting_started");
  if (!lead.workingEmail?.trim()) codes.push(lead.publishedEmailCandidate?.trim() ? "published_only" : "no_email");
  if (system) {
    if (promise === "invitation") {
      if (system.calendar !== "connected") codes.push("calendar");
    } else if (system.sender !== "connected") codes.push("sender");
  }
  return codes;
}

/** The one next action, from the strongest blocker (or the promise, when nothing blocks). */
export function emailActionOf(promise: EmailPromise, primary: EmailBlockerCode | null): EmailAction {
  switch (primary) {
    case null:
      return promise === "invitation" ? "prepare_invite" : "compose";
    case "meeting_started":
      return "verify_or_reschedule";
    case "no_email":
      return "add_email";
    case "published_only":
      return "confirm_address";
    default:
      return "none";
  }
}

/** The blocker and the allowed actions, once (see the file comment). */
export function deriveEmailBlock(input: EmailBlockInput): EmailBlock {
  const system = input.system ?? null;
  const blockers = emailBlockerCodes(input).map((code) => blockerOf(code, input.lead, input.promise, system));
  const primary = blockers[0] ?? null;
  // The meeting's time has passed: Verify outcome / Reschedule send nothing, so an email-only restriction
  // (do not email, Email allowed No) doesn't hold them back; another rep's lead or a contact stop does.
  const started = blockers.some((b) => b.code === "meeting_started");
  const emailOnly = primary?.code === "do_not_email" || primary?.code === "email_not_allowed";
  const next = started && emailOnly ? "verify_or_reschedule" : emailActionOf(input.promise, primary?.code ?? null);
  // Until the sender and calendar are known a send isn't offered: it might be blocked by them.
  const action = system === null && !input.systemUnavailable && (next === "compose" || next === "prepare_invite") ? "none" : next;
  return {
    promise: input.promise,
    blockers,
    primary,
    action,
    instruction: primary ? instructionOf(primary, blockers) : null,
    systemRead: system !== null,
  };
}

/** One line: the strongest blocker and who resolves it, then the others. */
function instructionOf(primary: EmailBlocker, blockers: EmailBlocker[]): string {
  const more = blockers.length > 1 ? ` Also: ${blockers.slice(1).map((b) => b.text.replace(/\.$/, "")).join("; ")}.` : "";
  return `${primary.text} ${primary.resolver}${more}`;
}

/**
 * Whether a send step's saved note points at a send control ("Use Write
 * email", "Send the calendar invite with Prepare invite"): shown while the
 * step is blocked, it would send the rep to a button that isn't there.
 */
export function noteNamesSendControl(note: string): boolean {
  return SEND_CONTROL.test(note);
}

const SEND_CONTROL = /\b(Write email|Prepare invite|Email from template)\b/;

/**
 * A blocked send step's note without the instructions that point at a send
 * control that isn't shown ("Use Write email: …", "Send the calendar invite
 * with Prepare invite: …", "Sending it from there completes this step", a
 * "(Write email fills in …)" aside), ending with a pointer to the blocker
 * shown under it. What the step is for stays, and so does "complete it by
 * hand" on a step that can be completed by hand (the meeting-day call and
 * email). `ending` replaces the pointer where no box is shown under the note
 * (a lead the viewer may not change): say why there instead.
 */
export function blockedStepNote(note: string, ending: string = BLOCKED_NOTE_ENDING): string {
  const withoutAsides = note.replace(/\s*\([^()]*\b(?:Write email|Prepare invite|Email from template)\b[^()]*\)/g, "");
  const kept = withoutAsides
    .split(/(?<=[.!?])\s+/)
    .flatMap((sentence) => {
      const trimmed = sentence.trim();
      if (!trimmed || SEND_CONTROL.test(trimmed)) return [];
      if (/^Sending it\b/.test(trimmed)) return /\bor complete it by hand\b/.test(trimmed) ? ["You can still complete it by hand."] : [];
      // The nurture check-in's "Log the call's outcome, send the email from this step, or complete it by hand".
      return [sentence.replace(/,\s*send the email from this step,\s*or\b/, " or")];
    });
  return [...kept, ending].join(" ");
}

/** The pointer a blocked step's note ends with, to the box shown under it. */
export const BLOCKED_NOTE_ENDING = "It can't go from here yet: see why below.";
