"use client";

import { createContext, startTransition, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { dockComposeInfoAction, sendDockEmailAction } from "@/app/actions/dock";
import { emailComposeInfoAction, sendLeadEmailAction } from "@/app/actions/email";
import { instantlyReplyInfoAction, sendInstantlyReplyAction } from "@/app/actions/instantly-replies";
import { useDockPills } from "@/components/dialer/dialer-dock";
import { DockSearchField } from "@/components/dock/dock-search";
import { HISTORY_HREF } from "@/components/dock/dial-entry";
import { ADDRESS_INPUT_ERROR, parseAddressInput, type DockEmailSent, type DockSuggestion } from "@/lib/dock";
import {
  BODY_MAX,
  checkDraft,
  GMAIL_CONNECT_RESULTS,
  GMAIL_RESULT_COOKIE,
  isGmailConnectResult,
  keptStepText,
  NOT_CONNECTED_MESSAGE,
  readConnectResult,
  SUBJECT_MAX,
  type ComposeInfo,
  type EmailSent,
  type SendRefusal,
} from "@/lib/email";
import { ANY_EMAIL_INSTRUCTION_MAX } from "@/lib/ai-draft";
import { PLACEHOLDERS, unfilledMessage, unfilledPlaceholders } from "@/lib/email-templates";
import type { InstantlyReplyInfo } from "@/lib/instantly-replies";
import { SHARED_SENDER_EMAIL, SHARED_SENDER_NOT_CONNECTED } from "@/lib/shared-sender";
import { useMailboxChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { PopupBlockedNotice, useGoogleConnect } from "@/components/google/use-google-connect";
import { popupAllowed } from "@/lib/google-popup";
import { OverlayTour } from "@/components/tours/overlay-tour";

/**
 * Email from the CRM (unit 2.10; docs/done/email.md, rule 7: "create a cool
 * UI for it like with justcall"): a compose panel docked in the workspace,
 * in the same family as the JustCall dialer dock (unit 2.6b,
 * src/components/dialer/dialer-dock.tsx). Mounted once in WorkspaceProvider,
 * so a draft survives moving between pages.
 *
 * - On a computer: a panel in the bottom-right corner (above the JustCall
 *   pill; on wide screens left of the open dialer), with a header (state
 *   dot, Minimise, Close), a status line, From (the person's own address,
 *   fixed), To (the lead's working email, fixed), Subject and the message.
 *   Minimised, it is a pill that says whose email it is.
 * - On a phone: the same panel fills the screen.
 * - Keyboard: it opens with the cursor in Subject; Ctrl/Cmd+Enter sends;
 *   Escape minimises (and the pill brings it back).
 *
 * "Email" (EmailButton) opens it for one lead. The panel asks the server
 * what it may do (`emailComposeInfoAction`): from and to, whether the shared
 * mailbox is connected, and why the server would refuse (do not call, do not
 * email, ...). Sending is `sendLeadEmailAction`; the server checks
 * everything again under the lead's lock, so nothing here is the gate.
 *
 * Unit 2.15 (docs/done/shared-sender.md): From is always the shared
 * mailbox, since unit 3.23 (docs/done/sender-identity.md)
 * `Hunza Khan <hunza.k@properlypr.com>`, whoever writes, and can't be
 * changed; his signature (`ComposeInfo.signature`, Settings → Email
 * signature) shows read-only under the message and the server appends it on
 * Send. While that mailbox isn't connected the status line says
 * "hunza.k@properlypr.com is not connected" and there is no Send button
 * (rule 3); it follows `mailbox.changed`, so a disconnect on another screen
 * shows at once. Only someone signed in as hunza.k@properlypr.com gets a
 * "Connect" button instead: the draft is kept in this tab's sessionStorage,
 * the browser goes to Google's consent screen (through /api/gmail/connect)
 * and comes back to the same page, with the result in a short-lived cookie
 * (`GMAIL_RESULT_COOKIE`); the panel opens again with the draft and says how
 * it went. It never sends by itself: the person presses Send. Since unit
 * 3.36, on a computer Google's screen opens in a popup window instead and the
 * panel stays open with the draft, then says how it went when the popup
 * closes (src/components/google/use-google-connect.tsx); the full-page trip
 * above stays for phones and for the link shown when the popup is blocked.
 *
 * Hydration: the Email buttons read a store that never changes identity
 * (`ComposerStore`), not a context value that changes (the same reason as
 * the dialer dock's `DockStore`).
 *
 * Unit 2.9: the same panel answers a reply to an Instantly campaign ("Reply"
 * on the record's Instantly conversation, `target.reply`). From is fixed to
 * the campaign mailbox the conversation is in, To to the lead's address in
 * it, the subject is "Re: …"; sending is `sendInstantlyReplyAction` with a key
 * made when the draft starts, so pressing Send again after a lost answer
 * never sends twice. No Google step: Instantly sends it.
 *
 * Unit 2.14 (the always-on dock; docs/done/dock.md): the "Email" pill is on
 * every signed-in page, in the dock's row next to the JustCall pill. With no
 * draft it starts a new email (`dock: true`, no lead yet) whose To is a
 * field with suggestions (src/components/dock/dock-search.tsx). Picking a
 * lead ties the draft to it, and from then on it is exactly the record's
 * email (`emailComposeInfoAction`, `sendLeadEmailAction`); "Change" unties
 * it. An address typed by hand is sent with `sendDockEmailAction`, which
 * checks it against every lead first, sends a lead's address through that
 * lead's own path, and saves an address no lead has to "My calls and
 * emails". Always from the shared mailbox; Instantly isn't offered here.
 * "e" (when not typing) opens it.
 *
 * Unit 5.2 (done rules inbox-templates.md 5 and follow-up.md 9b): "Draft
 * with AI" (`AiDraftStrip`) on any email to a lead: the CRM drafts the
 * subject and message from the lead's history, ending at its closing (the
 * signature is added on Send, unit 3.23), the rep edits or undoes it, and
 * nothing goes until Send.
 */

export interface ComposeTarget {
  /** The lead; null for a new email from the dock to an address typed by hand (unit 2.14). */
  leadId: string | null;
  organizationName: string;
  toName: string | null;
  toEmail: string;
  /** Unit 2.14: started from the dock's Email pill, so To can be changed. */
  dock?: boolean;
  /** Unit 2.9: answering a received Instantly email instead of a new email from the person's Gmail. */
  reply?: {
    messageId: string;
    subject: string;
    fromMailbox: string;
    campaignName: string | null;
  };
  /**
   * Unit 5.4: answering an email that reached hunza.k@properlypr.com (Reply on
   * the timeline). Sent from the shared mailbox like any email, to its sender,
   * "Re: subject", in the same Gmail thread.
   */
  gmailReply?: { receivedId: string; subject: string };
  /**
   * Unit 3.7a-2 (done rule follow-up.md 7): written from this follow-up step
   * ("Email from template"). The panel starts from the body for the step (its
   * template, filled in by the server), shows which step it is, and sending
   * marks the step done unless the rep unticks it.
   */
  step?: { taskId: string; title: string };
  /**
   * Unit 3.10 (done rule several-contacts.md 3): the contact of the lead it is
   * to (a contact's own Email button, or the To picker); left out, the
   * primary (the lead's working email).
   */
  contactId?: string | null;
}

/** The same draft: the same lead, the same email answered (or none), the same follow-up step (or none). */
function sameTarget(a: ComposeTarget, b: ComposeTarget): boolean {
  return (
    a.leadId === b.leadId &&
    (a.reply?.messageId ?? null) === (b.reply?.messageId ?? null) &&
    (a.gmailReply?.receivedId ?? null) === (b.gmailReply?.receivedId ?? null) &&
    (a.step?.taskId ?? null) === (b.step?.taskId ?? null)
  );
}

/** A random UUID (v4) for the draft's send key. */
function newSendKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Something typed that would be lost: a body, or a subject, other than the one it started with (unit
 * 3.7a-2: a step's template fills both, and that alone isn't the person's work).
 */
function isDirty(compose: { subject: string; body: string; initialSubject: string; initialBody: string }): boolean {
  return Boolean(
    (compose.body.trim() && compose.body.trim() !== compose.initialBody.trim()) ||
      (compose.subject.trim() && compose.subject.trim() !== compose.initialSubject.trim()),
  );
}

/** Who a draft is to, for its title and pill: the organization, else the address, else "New email". */
function draftLabel(target: ComposeTarget): string {
  return target.organizationName || target.toEmail.trim() || "New email";
}

/** Unit 2.14: a new email from the dock, to nobody yet. */
const NEW_DOCK_TARGET: ComposeTarget = { leadId: null, organizationName: "", toName: null, toEmail: "", dock: true };

/** What "Email" uses: one per workspace, never replaced. */
export class ComposerStore {
  private opener: (target: ComposeTarget) => void = () => {};
  private newOpener: () => void = () => {};

  setOpener(opener: (target: ComposeTarget) => void, newOpener: () => void) {
    this.opener = opener;
    this.newOpener = newOpener;
  }

  /** Opens the panel for this lead (or brings back the unfinished draft to another lead, and says so). */
  open(target: ComposeTarget) {
    this.opener(target);
  }

  /** Unit 2.14: the dock's Email pill and the "e" key: the draft there is, else a new email to anyone. */
  openNew() {
    this.newOpener();
  }
}

const ComposerContext = createContext<ComposerStore | null>(null);

/** The compose panel's controls, or null outside the workspace. Stable. */
export function useEmailComposer(): ComposerStore | null {
  return useContext(ComposerContext);
}

const DRAFT_KEY = "ppcrm:email-draft";
/** A draft kept for the trip to Google is offered back for this long. */
const DRAFT_TTL_MS = 30 * 60_000;

interface SavedDraft {
  target: ComposeTarget;
  subject: string;
  body: string;
  /** Unit 3.7b: whether a step's text was its AI draft or its template when the panel left for Google. */
  stepText?: Compose["stepText"];
  savedAt: number;
}

function saveDraft(draft: SavedDraft) {
  try {
    window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage blocked: the draft is lost on the trip to Google; the person is told before leaving.
  }
}

function takeDraft(): SavedDraft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY);
    window.sessionStorage.removeItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw) as SavedDraft;
    if (!draft?.target || (!draft.target.leadId && !draft.target.dock) || Date.now() - draft.savedAt > DRAFT_TTL_MS) return null;
    return {
      ...draft,
      subject: String(draft.subject ?? ""),
      body: String(draft.body ?? ""),
      stepText: keptStepText(draft.stepText, "ai_draft"),
    };
  } catch {
    return null;
  }
}

/**
 * Unit 5.2 (done rule inbox-templates.md 5): "Draft with AI" in a lead's
 * email. The rep may type what the email is for (or nothing); the CRM drafts
 * the subject and message from the lead's history (POST
 * /api/leads/:id/email-draft, src/server/ai-draft-any.ts) and they replace
 * the panel's text, which Undo puts back. Nothing is sent until Send.
 */
interface AiDraftState {
  /** The instruction row is open. */
  open: boolean;
  instruction: string;
  /** A draft is being asked for (the fields wait, and Send with them). */
  drafting: boolean;
  /** Why the last request gave nothing; the panel's text is untouched. */
  error: string | null;
  /** While the panel holds a draft asked for here: where it came from (null otherwise). */
  note: string | null;
  /** The subject and message the draft replaced, for Undo. */
  undo: { subject: string; body: string } | null;
}

const NO_AI: AiDraftState = { open: false, instruction: "", drafting: false, error: null, note: null, undo: null };
/** The browser gives up a little after the server's own 45 s limit. */
const AI_DRAFT_CLIENT_TIMEOUT_MS = 60_000;
const AI_DRAFT_FAILED = "The CRM couldn't draft this email. Your text is as it was: try again, or write it yourself.";

type Phase =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "sending" }
  /** Unit 3.36: `popup` while Google's page is open in a popup window (the panel stays as it is). */
  | { kind: "connecting"; popup?: boolean }
  | { kind: "error"; message: string; refusal: SendRefusal | "load" };

interface Compose {
  target: ComposeTarget;
  info: ComposeInfo | null;
  /** Unit 2.9: what the server says about the reply (from, to, why it would refuse). */
  replyInfo: InstantlyReplyInfo | null;
  /** Unit 2.9: this draft's key; the same key again sends nothing twice. */
  sendKey: string;
  /** The subject the draft started with ("Re: …" for a reply), so it alone isn't an unsaved draft. */
  initialSubject: string;
  /** Unit 3.7a-2: the body it started with (a step's template), likewise. */
  initialBody: string;
  subject: string;
  body: string;
  /** Unit 3.7a-2: from a follow-up step, mark the step done when the email is sent (ticked by default). */
  completeStep: boolean;
  /**
   * Unit 3.7b: from Email requested's first step with an AI draft, which text
   * the panel holds: the draft (it opens with it) or the template the rep
   * went back to. `confirmSwitch`: switching (to that text) would replace
   * their edits, so it asks first.
   */
  stepText: "ai_draft" | "template";
  confirmSwitch: "ai_draft" | "template" | null;
  /** Unit 5.2: "Draft with AI" (done rule inbox-templates.md 5). */
  ai: AiDraftState;
  phase: Phase;
  /** A note from the trip to Google ("hunza.k@properlypr.com is connected…"), good or bad. */
  notice: { text: string; tone: "good" | "bad" } | null;
  minimised: boolean;
  confirmDiscard: boolean;
  /** Bumped to move the cursor into the panel again. */
  focusKey: number;
}

export function EmailComposerProvider({ children }: { children: React.ReactNode }) {
  const [store] = useState(() => new ComposerStore());
  const [compose, setCompose] = useState<Compose | null>(null);
  const composeRef = useRef(compose);
  const toast = useToast();
  const pills = useDockPills();
  useEffect(() => {
    composeRef.current = compose;
  });

  const load = useCallback((target: ComposeTarget) => {
    const reply = target.reply;
    startTransition(async () => {
      if (reply) {
        // Unit 2.9: a reply through Instantly; no Gmail involved.
        let result: Awaited<ReturnType<typeof instantlyReplyInfoAction>>;
        try {
          result = await instantlyReplyInfoAction(reply.messageId);
        } catch {
          result = { ok: false, error: "The reply couldn't be started. Check your connection and try again." };
        }
        setCompose((current) => {
          if (!current || !sameTarget(current.target, target)) return current;
          if (!result.ok) return { ...current, phase: { kind: "error", message: result.error, refusal: "load" } };
          return { ...current, replyInfo: result.data, phase: { kind: "ready" } };
        });
        return;
      }
      let result: Awaited<ReturnType<typeof emailComposeInfoAction>>;
      try {
        // Unit 2.14: a new email from the dock with no lead picked asks only who it is from.
        // Unit 5.4: a reply to a received email asks about that email too.
        // Unit 3.7a-2: from a follow-up step, the step too (the server fills its template).
        result = target.leadId
          ? await emailComposeInfoAction(target.leadId, target.gmailReply?.receivedId ?? null, target.step?.taskId ?? null, target.contactId ?? null)
          : await dockComposeInfoAction();
      } catch {
        result = { ok: false, error: "The email couldn't be started. Check your connection and try again." };
      }
      setCompose((current) => {
        if (!current || !sameTarget(current.target, target)) return current;
        // Unit 3.10: an answer for a contact picked before the one picked now.
        if ((current.target.contactId ?? null) !== (target.contactId ?? null)) return current;
        if (!result.ok) return { ...current, phase: { kind: "error", message: result.error, refusal: "load" } };
        const step = result.data.step;
        // The step's draft fills an untouched panel only: a draft brought back from the trip to Google keeps its text.
        const untouched = current.subject === current.initialSubject && current.body === current.initialBody;
        if (step && untouched) {
          return {
            ...current,
            info: result.data,
            phase: { kind: "ready" },
            subject: step.subject,
            body: step.body,
            initialSubject: step.subject,
            initialBody: step.body,
            // Unit 3.7b: an AI draft from the call opens first; the template is a button away.
            stepText: step.source,
          };
        }
        // A kept draft says which text it was (the AI draft only while the step still has one).
        return { ...current, info: result.data, phase: { kind: "ready" }, stepText: keptStepText(current.stepText, step?.source) };
      });
    });
  }, []);

  const begin = useCallback(
    (target: ComposeTarget, draft?: { subject: string; body: string; stepText?: Compose["stepText"] }, notice: Compose["notice"] = null) => {
      const initialSubject = target.reply?.subject ?? target.gmailReply?.subject ?? "";
      setCompose((current) => ({
        target,
        info: null,
        replyInfo: null,
        sendKey: newSendKey(),
        initialSubject,
        initialBody: "",
        subject: draft?.subject ?? initialSubject,
        body: draft?.body ?? "",
        completeStep: true,
        stepText: draft?.stepText ?? "template",
        confirmSwitch: null,
        ai: NO_AI,
        phase: { kind: "loading" },
        notice,
        minimised: false,
        confirmDiscard: false,
        focusKey: (current?.focusKey ?? 0) + 1,
      }));
      load(target);
    },
    [load],
  );

  useEffect(() => {
    store.setOpener(
      (target) => {
        const current = composeRef.current;
        // Unit 3.10: a contact's own Email button on a draft to another contact of the same lead, untouched,
        // starts again for that contact; otherwise the draft there is comes back.
        const otherContact =
          target.contactId != null && (current?.target.contactId ?? current?.info?.contactId ?? null) !== target.contactId;
        if (current && sameTarget(current.target, target) && !(otherContact && !isDirty(current))) {
          setCompose({ ...current, minimised: false, focusKey: current.focusKey + 1 });
          return;
        }
        if (current && isDirty(current)) {
          // One email at a time: an unfinished draft to someone else comes back first.
          setCompose({ ...current, minimised: false, focusKey: current.focusKey + 1 });
          const to = current.target.organizationName || current.target.toEmail.trim();
          toast({ message: to ? `Send or discard your email to ${to} first.` : "Send or discard your new email first.", tone: "error" });
          return;
        }
        begin(target);
      },
      () => {
        // Unit 2.14: the Email pill and "e": the draft there is, or a new one to anyone.
        const current = composeRef.current;
        if (current) setCompose({ ...current, minimised: false, focusKey: current.focusKey + 1 });
        else begin(NEW_DOCK_TARGET);
      },
    );
    return () => store.setOpener(() => {}, () => {});
  }, [store, begin, toast]);

  /** Unit 2.14: the dock's To field. Typing unties the draft from a lead; picking ties it to one. */
  const retarget = useCallback(
    (next: ComposeTarget) => {
      setCompose((current) => {
        if (!current) return current;
        const keepSender = current.info ? { ...current.info, leadId: "", organizationName: "", toName: null, toEmail: "", blocked: null } : null;
        // Unit 5.2: a draft asked for (and its Undo) was about the lead it was for.
        const ai = current.target.leadId !== next.leadId ? NO_AI : current.ai;
        if (next.leadId) {
          // Exactly the record's email from here: the lead's own compose info (why the server would refuse, if it would).
          return { ...current, target: next, info: null, phase: { kind: "loading" }, notice: null, ai };
        }
        return {
          ...current,
          target: next,
          ai,
          info: keepSender,
          phase: keepSender ? (current.phase.kind === "sending" || current.phase.kind === "connecting" ? current.phase : { kind: "ready" }) : current.phase,
        };
      });
      // A picked lead loads its own info; going back to an address keeps the sender's (asked again only if
      // the lead's hadn't arrived). Typing an address asks nothing: the first load is in flight or done.
      const before = composeRef.current;
      if (next.leadId || (before?.target.leadId && !before.info)) load(next);
    },
    [load],
  );

  /** Unit 3.10: the To picker: the same draft, to another contact of the lead (its info is read again). */
  const pickContact = useCallback(
    (contactId: string) => {
      const current = composeRef.current;
      if (!current || !current.target.leadId || current.phase.kind === "sending") return;
      const next = { ...current.target, contactId };
      setCompose((now) => (now ? { ...now, target: next, phase: { kind: "loading" }, notice: null } : now));
      load(next);
    },
    [load],
  );

  // Back from Google (the result cookie): reopen the kept draft and say how it went. Read once:
  // the cookie is cleared at once, so React running this twice in development finds nothing the second time.
  useEffect(() => {
    const result = readConnectResult(document.cookie);
    if (!result) return;
    document.cookie = `${GMAIL_RESULT_COOKIE}=; Max-Age=0; path=/; SameSite=Lax`;
    const draft = takeDraft();
    const text = GMAIL_CONNECT_RESULTS[result];
    const tone = result === "connected" ? "good" : "bad";
    if (draft) {
      // After hydration, as a separate update: the panel isn't part of the server's HTML.
      // Not cancelled on cleanup: the cookie and the draft are already taken.
      setTimeout(() => begin(draft.target, draft, { text, tone }), 0);
      return;
    }
    toast({ message: text, tone: tone === "good" ? "done" : "error" });
  }, [begin, toast]);

  // Unit 2.15 (rule 3): the shared mailbox was connected or lost on some screen. An open draft says
  // at once whether anyone can send (Send goes away while it isn't connected); the text stays.
  useMailboxChanges((event) => {
    setCompose((current) => {
      if (!current?.info || current.target.reply || current.info.connected === event.connected) return current;
      const info = { ...current.info, connected: event.connected };
      const stale = current.phase.kind === "error" && (current.phase.refusal === "connect" || current.phase.refusal === "reconnect");
      return { ...current, info, notice: null, phase: event.connected && stale ? { kind: "ready" } : current.phase };
    });
  });

  const update = useCallback((patch: Partial<Compose>) => setCompose((current) => (current ? { ...current, ...patch } : current)), []);

  // Unit 3.36: Google's page opens in a popup and the panel stays open with the draft; on a phone (or when
  // the popup is blocked and the person follows the link) it is the full-page trip as before.
  const { start: startGoogle, blockedHref: googleBlockedHref, clearBlocked: clearGoogleBlocked } = useGoogleConnect();
  const keepDraft = useCallback(() => {
    const current = composeRef.current;
    if (current) saveDraft({ target: current.target, subject: current.subject, body: current.body, stepText: current.stepText, savedAt: Date.now() });
  }, []);
  const connect = useCallback(() => {
    const current = composeRef.current;
    if (!current) return;
    const here = `${window.location.pathname}${window.location.search}`;
    const href = `/api/gmail/connect?returnTo=${encodeURIComponent(here)}`;
    if (!popupAllowed(window)) {
      keepDraft();
      update({ phase: { kind: "connecting" }, notice: null });
      // A full page load: the route answers with a redirect to Google, which the client router can't follow.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign(href);
      return;
    }
    const before = current.phase;
    const started = startGoogle({
      href,
      service: "gmail",
      onResult: (found) => {
        if (!isGmailConnectResult(found)) return;
        const good = found === "connected" || found === "connected_no_read";
        setCompose((now) => {
          if (!now) return now;
          const phase: Phase = now.phase.kind === "connecting" ? { kind: "ready" } : now.phase;
          // The mailbox is stored by now; `mailbox.changed` says the same a moment later.
          const info = good && now.info ? { ...now.info, connected: true } : now.info;
          return { ...now, info, phase, notice: { text: GMAIL_CONNECT_RESULTS[found], tone: good ? "good" : "bad" } };
        });
      },
      // Rule 3: as it was before Connect was pressed (the hook says "Google connection cancelled").
      onCancel: () => setCompose((now) => (now && now.phase.kind === "connecting" ? { ...now, phase: before } : now)),
    });
    if (started === "popup") update({ phase: { kind: "connecting", popup: true }, notice: null });
  }, [keepDraft, startGoogle, update]);

  const sendReply = useCallback(
    (current: Compose) => {
      const reply = current.target.reply;
      if (!reply || !current.replyInfo || current.replyInfo.blocked) return;
      const checked = checkDraft({ subject: current.subject, body: current.body });
      if (!checked.ok) {
        update({ phase: { kind: "error", message: checked.error, refusal: "error" } });
        return;
      }
      const target = current.target;
      const sendKey = current.sendKey;
      update({ phase: { kind: "sending" }, notice: null, confirmDiscard: false });
      startTransition(async () => {
        let result: Awaited<ReturnType<typeof sendInstantlyReplyAction>>;
        try {
          result = await sendInstantlyReplyAction(reply.messageId, checked.draft, sendKey);
        } catch {
          result = {
            ok: false,
            error: "The reply may not have been sent: the connection dropped. Press Send again: the CRM won't send it twice.",
          };
        }
        if (result.ok) {
          setCompose((now) => (now && sameTarget(now.target, target) ? null : now));
          toast({
            message: result.data.already
              ? `That reply had already gone to ${result.data.toEmail}; it wasn't sent twice.`
              : `Reply sent to ${result.data.toEmail} from ${result.data.fromMailbox} through Instantly.`,
          });
          return;
        }
        const message = result.error;
        setCompose((now) => {
          if (!now || !sameTarget(now.target, target)) return now;
          return { ...now, phase: { kind: "error", message, refusal: "error" }, minimised: false };
        });
      });
    },
    [toast, update],
  );

  // Unit 5.2 (done rule inbox-templates.md 5): "Draft with AI". A route handler, not a Server Action, so
  // the half-minute it can take doesn't hold up the tab's other actions; the answer only fills the panel.
  const aiRequest = useRef<{ controller: AbortController; cancel: () => void } | null>(null);
  const draftWithAi = useCallback(() => {
    const current = composeRef.current;
    const leadId = current?.target.leadId;
    if (!current || !leadId || current.target.reply || current.ai.drafting || !current.info || current.info.blocked) return;
    const target = current.target;
    const controller = new AbortController();
    let reason: "cancel" | "timeout" | null = null;
    aiRequest.current?.cancel();
    aiRequest.current = {
      controller,
      cancel: () => {
        reason = "cancel";
        controller.abort();
      },
    };
    const timer = window.setTimeout(() => {
      reason = "timeout";
      controller.abort();
    }, AI_DRAFT_CLIENT_TIMEOUT_MS);
    setCompose((now) => (now && sameTarget(now.target, target) ? { ...now, ai: { ...now.ai, drafting: true, error: null } } : now));
    void (async () => {
      let outcome: { ok: true; subject: string; body: string; note: string } | { ok: false; error: string | null };
      try {
        const response = await fetch(`/api/leads/${encodeURIComponent(leadId)}/email-draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instruction: current.ai.instruction,
            replyTo: target.gmailReply?.receivedId ?? null,
            stepTaskId: target.step?.taskId ?? null,
          }),
          signal: controller.signal,
        });
        const data = (await response.json().catch(() => ({}))) as { subject?: unknown; body?: unknown; note?: unknown; error?: unknown };
        outcome =
          response.ok && typeof data.subject === "string" && typeof data.body === "string"
            ? { ok: true, subject: data.subject, body: data.body, note: typeof data.note === "string" ? data.note : "" }
            : { ok: false, error: typeof data.error === "string" ? data.error : AI_DRAFT_FAILED };
      } catch {
        outcome = {
          ok: false,
          error:
            reason === "cancel"
              ? null
              : reason === "timeout"
                ? "The draft took too long, so the CRM stopped waiting. Your text is as it was: try again, or write it yourself."
                : "The draft couldn't be asked for: check your connection. Your text is as it was.",
        };
      } finally {
        window.clearTimeout(timer);
        if (aiRequest.current?.controller === controller) aiRequest.current = null;
      }
      setCompose((now) => {
        if (!now || !sameTarget(now.target, target)) return now;
        if (!outcome.ok) return { ...now, ai: { ...now.ai, drafting: false, error: outcome.error, open: outcome.error === null || now.ai.open } };
        return {
          ...now,
          // A reply keeps its "Re: …" subject, so it stays in the thread.
          subject: target.gmailReply ? now.subject : outcome.subject,
          body: outcome.body,
          confirmSwitch: null,
          phase: now.phase.kind === "error" && now.phase.refusal === "error" ? { kind: "ready" } : now.phase,
          ai: { open: false, instruction: now.ai.instruction, drafting: false, error: null, note: outcome.note, undo: { subject: now.subject, body: now.body } },
        };
      });
    })();
  }, []);

  const cancelAiDraft = useCallback(() => aiRequest.current?.cancel(), []);

  const undoAiDraft = useCallback(() => {
    setCompose((now) => {
      if (!now?.ai.undo) return now;
      return { ...now, subject: now.ai.undo.subject, body: now.ai.undo.body, ai: { ...now.ai, note: null, undo: null, error: null } };
    });
  }, []);

  const send = useCallback(() => {
    const current = composeRef.current;
    if (current?.ai.drafting) return;
    if (current?.target.reply) {
      if (current.phase.kind !== "sending") sendReply(current);
      return;
    }
    if (!current || !current.info || current.phase.kind === "sending" || current.phase.kind === "connecting") return;
    if (current.info.blocked) return;
    const checked = checkDraft({ subject: current.subject, body: current.body });
    if (!checked.ok) {
      update({ phase: { kind: "error", message: checked.error, refusal: "error" } });
      return;
    }
    const leadId = current.target.leadId;
    const target = current.target;
    const replyTo = current.target.gmailReply?.receivedId ?? null;
    // Unit 2.14: an address typed by hand in the dock; the server checks it against every lead.
    const typed = leadId ? null : parseAddressInput(current.target.toEmail);
    if (!leadId && !typed) {
      update({ phase: { kind: "error", message: ADDRESS_INPUT_ERROR, refusal: "error" } });
      return;
    }
    // Unit 3.7a-2 (done rule follow-up.md 7): a step's email goes only once the rep has replaced every
    // placeholder the CRM couldn't fill (the server refuses it too).
    const step = leadId && current.target.step && !replyTo ? { taskId: current.target.step.taskId, complete: current.completeStep } : null;
    const unfilled = step ? unfilledMessage(unfilledPlaceholders(checked.draft.subject, checked.draft.body)) : null;
    if (unfilled) {
      update({ phase: { kind: "error", message: unfilled, refusal: "error" } });
      return;
    }
    if (!current.info.connected) {
      // Rule 3: nobody can send; only hunza.k@properlypr.com can connect it from here.
      if (current.info.canConnect) connect();
      return;
    }
    update({ phase: { kind: "sending" }, notice: null, confirmDiscard: false });
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof sendDockEmailAction>> | Awaited<ReturnType<typeof sendLeadEmailAction>>;
      try {
        result = leadId
          ? await sendLeadEmailAction(
              leadId,
              { ...checked.draft, ...(replyTo ? {} : { contactId: current.target.contactId ?? current.info?.contactId ?? null }) },
              replyTo,
              step,
            )
          : await sendDockEmailAction({ to: typed!, ...checked.draft });
      } catch {
        result = {
          ok: false,
          error: `The email may not have been sent: the connection dropped. Check the Sent folder of ${SHARED_SENDER_EMAIL} before sending again.`,
          refusal: "error",
        };
      }
      if (result.ok) {
        setCompose((now) => (now && sameTarget(now.target, target) ? null : now));
        // Unit 2.14: where a dock email went (a lead's timeline, or the person's own history); undefined from the record.
        const matched = (result.data as Partial<DockEmailSent>).matched;
        const from = result.data.fromEmail;
        // Unit 3.7a-2: from a follow-up step, whether the step is done now.
        const sentStep = (result.data as Partial<EmailSent>).step;
        const stepLine = sentStep ? (sentStep.completed ? ` Step done: ${sentStep.title}.` : sentStep.note ? ` ${sentStep.note}` : "") : "";
        toast({
          message:
            (matched === null
              ? `Email sent to ${result.data.toEmail} from ${from}. It isn't on any lead, so it's saved to My calls and emails.`
              : matched
                ? `Email sent to ${result.data.toEmail} from ${from}. It's on ${matched.organizationName}'s timeline.`
                : `Email sent to ${result.data.toEmail} from ${from}.`) + stepLine,
        });
        return;
      }
      const { error, refusal } = result;
      setCompose((now) => {
        if (!now || !sameTarget(now.target, target)) return now;
        const info = now.info && (refusal === "connect" || refusal === "reconnect") ? { ...now.info, connected: false } : now.info;
        return { ...now, info, phase: { kind: "error", message: error, refusal }, minimised: false };
      });
    });
  }, [connect, sendReply, toast, update]);

  return (
    <ComposerContext.Provider value={store}>
      {children}
      {compose ? (
        <ComposePanel
          compose={compose}
          pills={pills}
          onChange={update}
          onRetarget={retarget}
          onPickContact={pickContact}
          onSend={send}
          onConnect={connect}
          googleBlockedHref={googleBlockedHref}
          onFollowGoogleBlocked={keepDraft}
          onRetryLoad={() => {
            update({ phase: { kind: "loading" } });
            load(compose.target);
          }}
          onUseStep={(offer) => begin({ ...compose.target, step: offer })}
          onAiDraft={draftWithAi}
          onAiCancel={cancelAiDraft}
          onAiUndo={undoAiDraft}
          onClose={() => {
            aiRequest.current?.cancel();
            clearGoogleBlocked();
            setCompose(null);
          }}
        />
      ) : pills ? (
        // Unit 2.14: the Email pill is always there; with no draft it starts a new email to anyone.
        createPortal(<NewEmailPill onOpen={() => store.openNew()} />, pills)
      ) : null}
    </ComposerContext.Provider>
  );
}

const PILL_CLASS =
  "pointer-events-auto order-1 inline-flex min-h-11 max-w-full min-w-0 animate-rise items-center gap-2 rounded-full border border-ruling bg-sheet px-4 text-sm font-semibold text-carbon shadow-[0_6px_20px_rgb(18_21_49/0.22)] hover:bg-wash";

function NewEmailPill({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="Write an email"
      aria-keyshortcuts="e"
      title="Write an email (E)"
      data-email-pill="new"
      className={PILL_CLASS}
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
        <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
        <path d="m2.5 4.5 5.5 4.3 5.5-4.3" />
      </svg>
      <span>Email</span>
    </button>
  );
}

function Dot({ compose }: { compose: Compose }) {
  const { phase, info, replyInfo } = compose;
  const busy = phase.kind === "sending" || phase.kind === "connecting" || phase.kind === "loading";
  const loaded = compose.target.reply ? replyInfo : info;
  const tone =
    phase.kind === "error" || loaded?.blocked
      ? "bg-stop"
      : busy
        ? "bg-focus"
        : info && !info.connected
          ? "bg-slip"
          : loaded
            ? "bg-focus"
            : "bg-ruling";
  return <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-full ${tone} ${busy ? "animate-pulse-dot" : ""}`} />;
}

function statusLine(compose: Compose): { text: string; tone: "plain" | "good" | "bad" } {
  const { phase, info, notice, replyInfo, target } = compose;
  if (phase.kind === "error") return { text: phase.message, tone: "bad" };
  if (target.reply) {
    // Unit 2.9: a reply through Instantly, from the campaign's mailbox.
    const mailbox = replyInfo?.fromMailbox ?? target.reply.fromMailbox;
    if (phase.kind === "sending") return { text: `Sending through Instantly from ${mailbox}…`, tone: "plain" };
    if (phase.kind === "loading") return { text: "Checking this lead and the conversation…", tone: "plain" };
    if (replyInfo?.blocked) return { text: replyInfo.blocked, tone: "bad" };
    const campaign = replyInfo?.campaignName ?? target.reply.campaignName;
    return {
      text: `Replies in this campaign conversation${campaign ? ` (“${campaign}”)` : ""} through Instantly, from the mailbox that sent the campaign. It shows in Instantly's Unibox too.`,
      tone: "plain",
    };
  }
  if (phase.kind === "sending") return { text: `Sending from ${info?.fromEmail ?? SHARED_SENDER_EMAIL}…`, tone: "plain" };
  if (phase.kind === "connecting") {
    return { text: phase.popup ? "Finish in the Google window. Your draft stays here." : "Opening Google… your draft is kept.", tone: "plain" };
  }
  if (phase.kind === "loading") return { text: target.leadId ? "Checking this lead and the CRM's mailbox…" : "Checking the CRM's mailbox…", tone: "plain" };
  if (info?.blocked) return { text: info.blocked, tone: "bad" };
  if (notice && (notice.tone === "bad" || info?.connected)) return { text: notice.text, tone: notice.tone };
  if (info && !info.connected) {
    // Unit 2.15, rule 3: nobody can send. hunza.k is asked to connect it; everyone else is told who can.
    return info.canConnect
      ? {
          text: `${SHARED_SENDER_NOT_CONNECTED}, so nobody can send email from the CRM. Connect it: Google asks you once to let the CRM send as ${SHARED_SENDER_EMAIL} and read the replies. The CRM never sees your password and never deletes, moves or labels your mail.`,
          tone: "bad",
        }
      : { text: NOT_CONNECTED_MESSAGE, tone: "bad" };
  }
  if (!target.leadId) {
    return {
      text: `Type an address, or a name or organization to pick a lead. Sends from ${SHARED_SENDER_EMAIL}, the CRM's shared mailbox; to a lead, it goes on the lead's timeline under your name.`,
      tone: "plain",
    };
  }
  if (target.gmailReply) {
    // Unit 5.4: answering an email that reached the shared mailbox.
    return {
      text: `Replies from ${SHARED_SENDER_EMAIL} in the same Gmail thread as their email. The lead's timeline says you sent it.`,
      tone: "plain",
    };
  }
  return { text: `Sends from ${SHARED_SENDER_EMAIL}, the CRM's shared mailbox. The lead's timeline says you sent it.`, tone: "plain" };
}

/**
 * Unit 3.7a-2 (done rule follow-up.md 7): above the subject, when the email
 * is written from a follow-up step: which step, which template filled it,
 * the placeholders still to replace (named, with why the CRM had nothing for
 * them; they go as the text is edited), and "Mark this step done when the
 * email is sent" (ticked). Opened for a step that can't be used, the line
 * says why. Opened without a step on a lead whose open step is an email,
 * an offer to use that step's template, or its AI draft when one is ready
 * (unit 3.7b), only while nothing has been typed.
 */
function StepStrip({
  compose,
  busy,
  dirty,
  onChange,
  onUseStep,
}: {
  compose: Compose;
  busy: boolean;
  dirty: boolean;
  onChange: (patch: Partial<Compose>) => void;
  onUseStep: (step: { taskId: string; title: string }) => void;
}) {
  const { target, info } = compose;
  const checkboxId = useId();
  if (!info || !target.leadId) return null;
  if (target.step && info.step) {
    const step = info.step;
    const left = unfilledPlaceholders(compose.subject, compose.body);
    // Units 3.7b and 3.7b-2 (done rules follow-up.md 9 and 9a): an email step may open with the CRM's AI draft
    // (from the call's transcript, or the lead's calls, emails and replies); the rep can go back to the
    // template (and to the draft again).
    const draft = step.ai?.state === "ready" ? step.ai : null;
    // Unit 5.2: the panel holds a draft the rep asked for with "Draft with AI" (its note is in that strip).
    const requested = compose.ai.note !== null;
    const onDraft = !requested && Boolean(draft) && compose.stepText === "ai_draft";
    // The template's own missing values only while the template is the text; otherwise a placeholder is "still in the text".
    const missing = requested ? [] : draft && !onDraft ? (step.template?.missing ?? []) : step.missing;
    const edited = compose.subject !== compose.initialSubject || compose.body !== compose.initialBody;
    const switchTo = (to: "ai_draft" | "template") => {
      const text = to === "template" ? step.template : draft;
      // Without a step draft, the panel's starting text is the template (`step.subject`/`body`).
      const chosen = text ?? (to === "template" ? { subject: step.subject, body: step.body } : null);
      if (!chosen) return;
      onChange({
        subject: chosen.subject,
        body: chosen.body,
        initialSubject: chosen.subject,
        initialBody: chosen.body,
        stepText: to,
        confirmSwitch: null,
        ai: { ...compose.ai, note: null, undo: null, error: null },
        // A placeholder refusal was about the text being replaced.
        ...(compose.phase.kind === "error" && compose.phase.refusal === "error" ? { phase: { kind: "ready" } as const } : {}),
      });
    };
    const askOrSwitch = (to: "ai_draft" | "template") => (edited ? onChange({ confirmSwitch: to }) : switchTo(to));
    // What the rep can go back to: the other of the two, or (after a requested draft) the step's draft and its template.
    const choices: ("ai_draft" | "template")[] = requested ? [...(draft ? (["ai_draft"] as const) : []), "template"] : draft ? [onDraft ? "template" : "ai_draft"] : [];
    const choiceLabel = (to: "ai_draft" | "template") =>
      requested ? (to === "template" ? "Use the template instead" : "Use the step's AI draft") : to === "template" ? "Use the template instead" : "Use the AI draft again";
    const confirmLabel = compose.confirmSwitch === "template" ? "Replace your edits with the template?" : "Replace your edits with the AI draft?";
    return (
      <div
        className="border-b border-ruling bg-pad px-3 py-2 text-sm"
        data-email-step={step.taskId}
        data-email-step-source={requested ? "requested" : onDraft ? "ai_draft" : "template"}
        data-tour="composer-template"
      >
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="rounded-chip border border-ruling bg-sheet px-2 py-0.5 text-xs font-semibold">Follow-up step</span>
          <span className="min-w-0 font-semibold wrap-break-word" data-email-step-title>
            {step.title}
          </span>
        </p>
        {requested ? (
          <p className="mt-1 text-copy">The message below is the AI draft you asked for. Edit anything before you send; nothing goes until you press Send.</p>
        ) : onDraft && draft ? (
          <p className="mt-1 wrap-break-word text-carbon" data-email-ai-draft="ready">
            <span className="mr-1.5 rounded-chip border border-ruling bg-sheet px-1.5 py-px text-xs font-semibold">AI draft</span>
            {draft.note} Edit it, or use the template instead; nothing goes until you press Send.
          </p>
        ) : (
          <>
            <p className="mt-1 text-copy">
              Filled in from the template &ldquo;{step.templateName}&rdquo;. Edit anything before you send; nothing goes until you press Send.
            </p>
            {step.ai && step.ai.state !== "ready" ? (
              <p className="mt-1 wrap-break-word text-copy" data-email-ai-draft={step.ai.state}>
                {step.ai.note}
              </p>
            ) : null}
          </>
        )}
        {choices.length && !busy && !compose.ai.drafting ? (
          compose.confirmSwitch ? (
            <div role="group" aria-label={confirmLabel} className="mt-2 flex flex-wrap items-center gap-2" data-email-switch-confirm>
              <span className="min-w-0 font-semibold wrap-break-word">{confirmLabel}</span>
              <button type="button" onClick={() => onChange({ confirmSwitch: null })} className="min-h-9 rounded-chip px-3 font-semibold hover:bg-wash">
                Keep editing
              </button>
              <button
                type="button"
                onClick={() => switchTo(compose.confirmSwitch!)}
                className="min-h-9 rounded-chip bg-carbon px-3 font-semibold text-sheet hover:opacity-90"
              >
                Replace
              </button>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap gap-2">
              {choices.map((to) => (
                <button
                  key={to}
                  type="button"
                  onClick={() => askOrSwitch(to)}
                  className="min-h-9 rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy"
                  data-email-switch={to}
                >
                  {choiceLabel(to)}
                </button>
              ))}
            </div>
          )
        ) : null}
        {left.length ? (
          <ul className="mt-1 space-y-0.5 font-semibold text-stop" data-email-placeholders aria-label="Placeholders to replace">
            {left.map((name) => (
              <li key={name} className="wrap-break-word">
                Replace {PLACEHOLDERS[name].token}: {missing.includes(name) ? PLACEHOLDERS[name].missing : "it's still in the text"}.
              </li>
            ))}
          </ul>
        ) : null}
        <label htmlFor={checkboxId} className="mt-1 flex min-h-10 cursor-pointer items-center gap-2 font-semibold">
          <input
            id={checkboxId}
            type="checkbox"
            checked={compose.completeStep}
            disabled={busy}
            onChange={(event) => onChange({ completeStep: event.target.checked })}
            className="size-4 shrink-0 accent-carbon"
            data-email-complete-step
          />
          Mark this step done when the email is sent
        </label>
      </div>
    );
  }
  if (target.step && info.stepNotice) {
    return (
      <p className="border-b border-ruling bg-pad px-3 py-2 text-sm text-copy" data-email-step-notice data-tour="composer-template">
        {info.stepNotice}
      </p>
    );
  }
  // Not while a "Draft with AI" request is out: using the step would start the panel again under it.
  if (!target.step && info.stepOffer && !dirty && !busy && !compose.ai.drafting) {
    const offer = info.stepOffer;
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ruling bg-pad px-3 py-2 text-sm" data-email-step-offer={offer.taskId} data-tour="composer-template">
        <span className="min-w-0 flex-1 wrap-break-word">
          This lead&apos;s follow-up step is an email: <span className="font-semibold">{offer.title}</span>
        </span>
        <button
          type="button"
          onClick={() => onUseStep({ taskId: offer.taskId, title: offer.title })}
          className="min-h-9 rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy"
        >
          {offer.aiDraft ? "Use its AI draft" : "Use its template"}
        </button>
      </div>
    );
  }
  return null;
}

/**
 * Unit 5.2 (done rule inbox-templates.md 5): "Draft with AI", between the
 * step strip and the subject, on any email to a lead (the record, the
 * slide-over, a step, a Reply, the dock once a lead is picked; not an
 * Instantly reply, which goes through Instantly). Folded, one button. Open,
 * "What's this email for?" (optional, one line) with Draft and Cancel; Enter
 * drafts, Escape folds it. Drafting, a status line and Stop; the fields wait.
 * Then the draft's note ("Drafted from …: check every word before sending")
 * with Undo (the text it replaced) and "Draft again"; or why it failed, the
 * text untouched.
 */
function AiDraftStrip({
  compose,
  busy,
  onChange,
  onDraft,
  onCancel,
  onUndo,
}: {
  compose: Compose;
  busy: boolean;
  onChange: (patch: Partial<Compose>) => void;
  onDraft: () => void;
  onCancel: () => void;
  onUndo: () => void;
}) {
  const { ai } = compose;
  const inputId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(ai.open);
  useEffect(() => {
    // Into the instruction when the row opens (not while drafting, not on every keystroke).
    if (ai.open && !wasOpen.current && !ai.drafting) inputRef.current?.focus({ preventScroll: true });
    wasOpen.current = ai.open;
  }, [ai.open, ai.drafting]);
  const setAi = (patch: Partial<AiDraftState>) => onChange({ ai: { ...ai, ...patch } });

  if (ai.drafting) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ruling bg-pad px-3 py-2 text-sm" data-email-ai="drafting">
        <span aria-hidden="true" className="size-2.5 shrink-0 animate-pulse-dot rounded-full bg-focus" />
        <span className="min-w-0 flex-1 wrap-break-word">
          Drafting from this lead&apos;s calls, emails, replies and outcomes&hellip; It can take up to a minute.
        </span>
        <button type="button" onClick={onCancel} className="min-h-9 rounded-chip px-3 font-semibold hover:bg-wash" data-email-ai-stop>
          Stop
        </button>
      </div>
    );
  }

  if (ai.open) {
    return (
      <div className="border-b border-ruling bg-pad px-3 py-2 text-sm" data-email-ai="open" data-tour="composer-ai">
        {ai.error ? (
          <p role="alert" className="mb-1 font-semibold wrap-break-word text-stop" data-email-ai-error>
            {ai.error}
          </p>
        ) : null}
        <label htmlFor={inputId} className="font-semibold">
          What&apos;s this email for? <span className="font-normal text-copy">(optional)</span>
        </label>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            id={inputId}
            value={ai.instruction}
            onChange={(event) => setAi({ instruction: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
                // Enter drafts (not while the email is being sent, as the Draft button); it never submits the email.
                event.preventDefault();
                if (!busy) onDraft();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setAi({ open: false });
              }
            }}
            maxLength={ANY_EMAIL_INSTRUCTION_MAX}
            autoComplete="off"
            enterKeyHint="go"
            aria-describedby={hintId}
            placeholder="Like: send our pricing and two examples of school coverage"
            className="min-h-10 min-w-0 flex-1 basis-52 rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy"
            data-email-ai-instruction
          />
          <button
            type="button"
            onClick={onDraft}
            disabled={busy}
            className="min-h-10 rounded-chip bg-carbon px-4 font-semibold text-sheet hover:bg-focus disabled:opacity-50"
            data-email-ai-go
          >
            Draft
          </button>
          <button type="button" onClick={() => setAi({ open: false, error: null })} className="min-h-10 rounded-chip px-3 font-semibold hover:bg-wash">
            Cancel
          </button>
        </div>
        <p id={hintId} className="mt-1 text-xs text-copy">
          Empty: the natural next email from this lead&apos;s history. The draft replaces the {compose.target.gmailReply ? "message" : "subject and message"}{" "}
          below (Undo puts {compose.target.gmailReply ? "it" : "them"} back) and ends at its closing; the signature below is added on Send. Nothing is
          sent until you press Send.
        </p>
      </div>
    );
  }

  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ruling px-3 py-2 text-sm"
      data-email-ai={ai.note ? "ready" : ai.error ? "failed" : "idle"}
      data-tour="composer-ai"
    >
      {ai.error ? (
        <p role="alert" className="min-w-0 basis-full font-semibold wrap-break-word text-stop" data-email-ai-error>
          {ai.error}
        </p>
      ) : null}
      {ai.note ? (
        <p className="min-w-0 flex-1 basis-56 wrap-break-word text-carbon" data-email-ai-note>
          <span className="mr-1.5 rounded-chip border border-ruling bg-sheet px-1.5 py-px text-xs font-semibold">AI draft</span>
          {ai.note}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setAi({ open: true, error: null })}
          disabled={busy}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-chip border border-ruling bg-sheet px-3 font-semibold hover:border-copy disabled:opacity-50"
          data-email-ai-open
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
            <path d="M2.5 13.5 9.8 6.2l1.9 1.9-7.3 7.3H2.5v-1.9Z" />
            <path d="M12 1.5v3M10.5 3h3M13.5 8.5v2M12.5 9.5h2" strokeLinecap="round" />
          </svg>
          {ai.note ? "Draft again" : "Draft with AI"}
        </button>
        {ai.note && ai.undo && !busy ? (
          <button type="button" onClick={onUndo} className="min-h-9 rounded-chip px-3 font-semibold hover:bg-wash" data-email-ai-undo>
            Undo
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ComposePanel({
  compose,
  pills,
  onChange,
  onRetarget,
  onPickContact,
  onSend,
  onConnect,
  googleBlockedHref,
  onFollowGoogleBlocked,
  onRetryLoad,
  onUseStep,
  onAiDraft,
  onAiCancel,
  onAiUndo,
  onClose,
}: {
  compose: Compose;
  /** The dock's pill row (unit 2.14), where the minimised pill goes. */
  pills: HTMLElement | null;
  onChange: (patch: Partial<Compose>) => void;
  /** Unit 2.14: the dock's To field changed who the draft is to. */
  onRetarget: (target: ComposeTarget) => void;
  /** Unit 3.10: the To picker chose another contact of the lead. */
  onPickContact: (contactId: string) => void;
  onSend: () => void;
  onConnect: () => void;
  /** Unit 3.36: the browser blocked Google's popup; the full-page address for the link (rule 4), or null. */
  googleBlockedHref: string | null;
  /** Keeps the draft before that link leaves the page. */
  onFollowGoogleBlocked: () => void;
  onRetryLoad: () => void;
  /** Unit 3.7a-2: "Use its template" for the lead's open email step. */
  onUseStep: (step: { taskId: string; title: string }) => void;
  /** Unit 5.2: "Draft with AI": ask, stop asking, put the replaced text back. */
  onAiDraft: () => void;
  onAiCancel: () => void;
  onAiUndo: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const toRef = useRef<HTMLInputElement>(null);
  // Unit 3.35e: the panel's element, for its first-run tour (which looks for its parts only inside it).
  const [panelElement, setPanelElement] = useState<HTMLElement | null>(null);
  const { target, info, replyInfo, phase, minimised } = compose;
  const reply = target.reply ?? null;
  const busy = phase.kind === "sending" || phase.kind === "connecting";
  // Unit 5.2: while a draft is being asked for, the text waits for it (Undo can bring the old text back).
  const drafting = compose.ai.drafting;
  const loading = phase.kind === "loading" || (phase.kind === "error" && phase.refusal === "load");
  // Unit 2.15: the shared mailbox isn't connected. Nobody can send; only hunza.k gets "Connect".
  const needsGoogle = !reply && Boolean(info && !info.connected);
  const canConnect = needsGoogle && Boolean(info?.canConnect);
  const blocked = Boolean(reply ? replyInfo?.blocked : info?.blocked);
  const dirty = isDirty(compose);
  const line = statusLine(compose);
  const toLabel = (reply ? replyInfo?.toName : info?.toName) ?? target.toName;
  // Unit 3.10: the To picker's contacts (a new email to a lead only), and the one the draft is to.
  const contactChoices = !reply && !target.gmailReply && target.leadId ? (info?.contacts ?? []) : [];
  const chosenContactId = target.contactId ?? info?.contactId ?? null;
  const chosenContact = contactChoices.find((c) => c.id === chosenContactId) ?? null;
  const toEmail = (reply ? replyInfo?.toEmail : info?.toEmail) ?? target.toEmail;
  const what = reply || target.gmailReply ? "Reply" : "Email";
  // Unit 2.14: a draft started from the dock, To not yet a lead (typed by hand, or empty).
  const freeTo = Boolean(target.dock && !target.leadId && !reply);
  const title = freeTo && !target.toEmail.trim() ? "New email" : `${what} to ${draftLabel(target)}`;

  // The cursor goes to Subject when the panel opens (or to the message once there is a subject).
  // The fields are disabled while the lead and the Gmail connection load, so this runs again
  // when they become usable (focus on a disabled field does nothing).
  const ready = !loading && !blocked;
  const wasMinimised = useRef(minimised);
  useEffect(() => {
    if (minimised) {
      if (!wasMinimised.current) pillRef.current?.focus();
    } else if (freeTo) {
      // Unit 2.14: a new email from the dock starts in To, and Gmail's answer arriving while the person
      // types there never moves the cursor away; once they are in Subject or the message, it stays there.
      const active = document.activeElement;
      if (active !== subjectRef.current && active !== bodyRef.current) toRef.current?.focus({ preventScroll: true });
    } else if (ready) {
      const field = compose.subject.trim() ? bodyRef.current : subjectRef.current;
      field?.focus({ preventScroll: true });
    }
    wasMinimised.current = minimised;
    // Only on open, minimise and restore; not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minimised, compose.focusKey, ready]);

  const discard = () => {
    if (dirty && !compose.confirmDiscard) {
      onChange({ confirmDiscard: true });
      return;
    }
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (canConnect) onConnect();
      else if (!needsGoogle) onSend();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (compose.confirmDiscard) onChange({ confirmDiscard: false });
      else onChange({ minimised: true });
    }
  };

  // Placement on a computer: bottom right, above the JustCall pill; on wide
  // screens left of the open dialer. Between 640 and 1023 px there is no room
  // beside the open dialer, so the panel and its pill sit one layer above it
  // (z-[41] over the dock's z-40) and Send is never covered. On a phone: the whole screen.
  const placement =
    "sm:[html[data-dialer-docked]:not([data-dialer-open])_&]:bottom-[4.25rem] lg:[html[data-dialer-open]_&]:right-[calc(367px+1.5rem)]";

  return (
    <>
      <section
        ref={setPanelElement}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        data-email-composer={minimised ? "minimised" : "open"}
        data-email-lead={target.leadId ?? undefined}
        data-email-dock={target.dock ? (target.leadId ? "lead" : "address") : undefined}
        data-email-phase={phase.kind}
        data-email-channel={reply ? "instantly" : "gmail"}
        onKeyDown={onKeyDown}
        className={`fixed inset-0 z-[41] flex animate-rise flex-col bg-sheet text-carbon sm:inset-auto sm:right-3 sm:bottom-3 sm:max-h-[calc(100dvh-1.5rem)] sm:w-120 sm:max-w-[calc(100vw-1.5rem)] sm:overflow-hidden sm:rounded-panel sm:border sm:border-ruling sm:shadow-[0_12px_40px_rgb(18_21_49/0.28)] ${placement} ${
          minimised ? "invisible pointer-events-none" : ""
        }`}
      >
        <div className="flex items-center gap-2 border-b border-ruling py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] pr-1.5 pl-3">
          <Dot compose={compose} />
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
            {title}
          </h2>
          <button
            type="button"
            onClick={() => onChange({ minimised: true })}
            aria-label={`Minimise the ${what.toLowerCase()}`}
            title="Minimise (Esc)"
            className="inline-flex size-10 items-center justify-center rounded-chip hover:bg-wash"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M3 11h10" />
            </svg>
          </button>
          <button
            type="button"
            onClick={discard}
            disabled={busy}
            aria-label={`Close the ${what.toLowerCase()}`}
            title={dirty ? `Discard this ${what.toLowerCase()}` : "Close"}
            className="inline-flex size-10 items-center justify-center rounded-chip hover:bg-wash disabled:opacity-40"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>

        <div
          role={line.tone === "bad" ? "alert" : "status"}
          data-email-status={line.tone}
          data-tour="composer-status"
          className={`flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ruling px-3 py-2 text-sm leading-snug break-words ${
            line.tone === "bad" ? "bg-stop-wash font-semibold text-stop" : line.tone === "good" ? "bg-wash font-semibold" : "text-copy"
          }`}
        >
          <span className="min-w-0 flex-1">{line.text}</span>
          {phase.kind === "error" && phase.refusal === "load" ? (
            <button type="button" onClick={onRetryLoad} className="min-h-9 rounded-chip border border-ruling px-3 font-semibold text-carbon hover:bg-sheet">
              Try again
            </button>
          ) : null}
          {phase.kind === "error" && phase.refusal === "reconnect" && info?.canConnect && !info.connected ? (
            <button type="button" onClick={onConnect} className="min-h-9 rounded-chip bg-carbon px-3 font-semibold text-sheet hover:bg-focus">
              Connect again
            </button>
          ) : null}
        </div>
        {googleBlockedHref && needsGoogle ? (
          <PopupBlockedNotice href={googleBlockedHref} onFollow={onFollowGoogleBlocked} className="mx-3 mt-2" />
        ) : null}

        <form
          className="flex min-h-0 flex-1 flex-col"
          aria-label={title}
          onSubmit={(event) => {
            event.preventDefault();
            if (canConnect) onConnect();
            else if (!needsGoogle) onSend();
          }}
        >
          {/* The fields and the signature scroll together when the screen is short (a phone), so the footer and Send
              below stay on screen and the message never runs over the signature (all-features.md rule 3). */}
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain" data-email-compose-body>
            <dl className="divide-y divide-ruling border-b border-ruling text-[0.9375rem]">
              <div className="flex min-w-0 items-baseline gap-3 px-3 py-2">
                <dt className="w-14 shrink-0 text-sm text-copy">From</dt>
                <dd className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2" data-email-from>
                  {reply ? (
                    <>
                      <span className="break-all text-copy">{replyInfo?.fromMailbox ?? reply.fromMailbox}</span>
                      <span className="rounded-chip bg-wash px-2 py-0.5 text-xs font-semibold text-carbon" data-email-instantly-mailbox>
                        Instantly mailbox
                      </span>
                    </>
                  ) : info ? (
                    // Unit 2.15: always the shared sender, fixed (not a field); since 3.23 as Hunza Khan, never the rep.
                    <>
                      <span className="min-w-0 break-all" data-email-from-line>
                        {info.fromName ? <span className="font-semibold">{info.fromName}</span> : null}{" "}
                        <span className="text-copy">&lt;{info.fromEmail}&gt;</span>
                      </span>
                      <span
                        className={`rounded-chip px-2 py-0.5 text-xs font-semibold ${info.connected ? "bg-wash text-carbon" : "bg-slip-wash text-carbon"}`}
                        data-email-gmail={info.connected ? "connected" : "not-connected"}
                      >
                        {info.connected ? "Shared mailbox" : "Not connected"}
                      </span>
                    </>
                  ) : (
                    <span className="block h-4 w-48 max-w-full rounded-chip bg-wash" aria-hidden="true" />
                  )}
                </dd>
              </div>
              {freeTo ? (
                // Unit 2.14: any address, or a lead picked from the suggestions.
                <div className="flex min-w-0 items-center gap-3 px-3" data-tour="composer-to">
                  <dt className="w-14 shrink-0 text-sm text-copy">To</dt>
                  <dd className="flex min-w-0 flex-1" data-email-to>
                    <DockSearchField
                      channel="email"
                      name="to"
                      label="To: an address, or a lead's name or organization"
                      placeholder="Address, organization or name"
                      value={target.toEmail}
                      picked={false}
                      inputRef={toRef}
                      readOnly={busy}
                      onChange={(value) => {
                        onRetarget({ ...NEW_DOCK_TARGET, toEmail: value });
                        if (phase.kind === "error" && phase.refusal === "error") onChange({ phase: info ? { kind: "ready" } : phase });
                      }}
                      onPick={(s: DockSuggestion) =>
                        onRetarget({
                          leadId: s.leadId,
                          organizationName: s.organizationName,
                          toName: s.personName,
                          toEmail: s.workingEmail ?? "",
                          dock: true,
                        })
                      }
                    />
                  </dd>
                </div>
              ) : (
                <div className="flex min-w-0 items-baseline gap-3 px-3 py-2" data-tour="composer-to">
                  <dt className="w-14 shrink-0 text-sm text-copy">To</dt>
                  <dd className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2" data-email-to>
                    {contactChoices.length > 1 ? (
                      // Unit 3.10 (several-contacts.md 3): which contact of the lead, the primary by default.
                      <label className="block w-full min-w-0">
                        <span className="sr-only">Which contact</span>
                        <select
                          value={chosenContact ? chosenContact.id : ""}
                          onChange={(e) => e.target.value && onPickContact(e.target.value)}
                          disabled={busy}
                          data-email-contact
                          className="block min-h-10 w-full min-w-0 rounded-chip border border-ruling bg-sheet px-2 text-sm"
                        >
                          {chosenContact ? null : (
                            // The draft's contact isn't one with an email (or none is chosen): say so rather than show another.
                            <option value="" disabled>
                              Choose a contact
                            </option>
                          )}
                          {contactChoices.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.label}
                              {c.isPrimary ? " (primary)" : ""} · {c.email}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    {toLabel ? <span className="font-semibold">{toLabel}</span> : null}
                    <span className="break-all">{toEmail}</span>
                    <span className="text-xs text-copy">
                      {reply
                        ? "the address in this conversation"
                        : target.gmailReply
                          ? "who wrote the email"
                          : chosenContact && !chosenContact.isPrimary
                            ? "a contact's email"
                            : target.dock
                              ? `${target.organizationName}'s working email`
                              : "the lead's working email"}
                    </span>
                    {target.dock && !busy ? (
                      <button
                        type="button"
                        onClick={() => onRetarget({ ...NEW_DOCK_TARGET })}
                        data-email-change-to
                        className="min-h-9 rounded-chip px-2 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
                      >
                        Change
                      </button>
                    ) : null}
                  </dd>
                </div>
              )}
            </dl>

            {/* Unit 3.7a-2 (done rule follow-up.md 7): the follow-up step this email is for, or an offer of it. */}
            {!reply && !loading && !blocked ? (
              <StepStrip compose={compose} busy={busy} dirty={dirty} onChange={onChange} onUseStep={onUseStep} />
            ) : null}

            {/* Unit 5.2 (done rule inbox-templates.md 5): "Draft with AI", for any email to a lead from the shared mailbox. */}
            {target.leadId && !reply && info && !loading && !blocked ? (
              <AiDraftStrip compose={compose} busy={busy} onChange={onChange} onDraft={onAiDraft} onCancel={onAiCancel} onUndo={onAiUndo} />
            ) : null}

            {/* Unit 3.35e: Subject and the message together, for the composer's tour (the same column as before). */}
            <div className="flex flex-1 flex-col" data-tour="composer-message">
              <label className="flex min-w-0 items-center gap-3 border-b border-ruling px-3">
                <span className="w-14 shrink-0 text-sm text-copy">Subject</span>
                <input
                  ref={subjectRef}
                  value={compose.subject}
                  onChange={(event) => onChange({ subject: event.target.value, phase: phase.kind === "error" && phase.refusal === "error" ? { kind: "ready" } : phase })}
                  maxLength={SUBJECT_MAX}
                  readOnly={busy || drafting}
                  disabled={loading || blocked}
                  autoComplete="off"
                  className="min-h-11 min-w-0 flex-1 bg-transparent py-2 text-base font-semibold outline-none placeholder:font-normal placeholder:text-copy disabled:opacity-60"
                  placeholder="What it's about"
                />
              </label>

              <label className="flex flex-1 flex-col">
                <span className="sr-only">Message</span>
                <textarea
                  ref={bodyRef}
                  value={compose.body}
                  onChange={(event) => onChange({ body: event.target.value, phase: phase.kind === "error" && phase.refusal === "error" ? { kind: "ready" } : phase })}
                  maxLength={BODY_MAX}
                  readOnly={busy || drafting}
                  disabled={loading || blocked}
                  rows={10}
                  className="min-h-48 w-full flex-1 resize-none bg-transparent px-3 py-3 text-base leading-relaxed outline-none placeholder:text-copy disabled:opacity-60 sm:min-h-56"
                  placeholder={`Hi${toLabel ? ` ${toLabel.split(" ")[0]}` : ""},`}
                />
              </label>
            </div>

            {/* Unit 3.23 (done rule sender-identity.md 2): Hunza Khan's signature, which the server appends under the
                message on Send. Read-only here, so the rep sees what goes out. Not for an Instantly reply (unit 2.9). */}
            {!reply && info?.signature ? (
              <div className="shrink-0 border-t border-dashed border-ruling px-3 py-2" data-email-signature data-tour="composer-signature">
                <p className="text-xs text-copy">Signature, added under your message when it&apos;s sent:</p>
                <p className="mt-0.5 max-h-28 overflow-y-auto text-sm leading-relaxed wrap-break-word whitespace-pre-line text-copy">
                  {info.signature}
                </p>
              </div>
            ) : null}
          </div>

          {compose.confirmDiscard ? (
            <div role="group" aria-label={`Discard this ${what.toLowerCase()}?`} className="flex flex-wrap items-center gap-2 border-t border-ruling bg-pad px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 font-semibold">Discard this {what.toLowerCase()}? It hasn&apos;t been sent.</span>
              <button type="button" onClick={() => onChange({ confirmDiscard: false })} className="min-h-10 rounded-chip px-3 font-semibold hover:bg-wash">
                Keep writing
              </button>
              <button type="button" onClick={onClose} className="min-h-10 rounded-chip bg-stop px-3 font-semibold text-sheet">
                Discard
              </button>
            </div>
          ) : null}

          <div
            className="flex flex-wrap items-center gap-2 border-t border-ruling px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
            data-tour="composer-send"
          >
            <span className="hidden min-w-0 flex-1 text-xs text-copy sm:block">
              {canConnect ? "Your draft is kept while Google asks." : needsGoogle ? "Your draft stays here until you close it." : "Ctrl+Enter to send · Esc to minimise"}
              {target.dock ? (
                <>
                  {" · "}
                  <Link href={HISTORY_HREF} className="font-semibold underline underline-offset-2 hover:text-carbon">
                    My calls and emails
                  </Link>
                </>
              ) : null}
            </span>
            <span className="min-w-0 flex-1 sm:hidden">
              {target.dock ? (
                <Link
                  href={HISTORY_HREF}
                  onClick={() => onChange({ minimised: true })}
                  className="text-xs font-semibold text-copy underline underline-offset-2"
                >
                  My calls and emails
                </Link>
              ) : null}
            </span>
            <button
              type="button"
              onClick={discard}
              disabled={busy}
              className="min-h-11 rounded-chip px-3 text-sm font-semibold text-copy hover:bg-wash hover:text-carbon disabled:opacity-40"
            >
              Discard
            </button>
            {/* Unit 2.15, rule 3: no Send while the shared mailbox isn't connected; hunza.k gets Connect instead. */}
            {needsGoogle && !canConnect ? null : (
              <button
                type="submit"
                disabled={loading || blocked || busy || drafting}
                data-email-send={needsGoogle ? "connect" : "send"}
                className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-chip bg-carbon px-4 text-sm font-semibold break-all text-sheet hover:bg-focus disabled:opacity-50"
              >
                {needsGoogle ? (
                  phase.kind === "connecting" ? (
                    phase.popup ? "Finish in the Google window…" : "Opening Google…"
                  ) : (
                    `Connect ${SHARED_SENDER_EMAIL}`
                  )
                ) : (
                  <>
                    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
                      <path d="M2 8.2 14 2.5l-3.2 11-3.1-4.1L2 8.2Z" />
                      <path d="m7.7 9.4 3-3" />
                    </svg>
                    {phase.kind === "sending" ? "Sending…" : "Send"}
                  </>
                )}
              </button>
            )}
          </div>
        </form>
      </section>

      {/* Unit 3.35e (first-run-tours.md rule 12): the composer's first-run tour, once the panel has loaded. Beside the
          panel, not in it, so Esc in the tour's card never minimises the panel. */}
      <OverlayTour screen="email-composer" open={!minimised} ready={!loading} overlay={panelElement} />

      {/* Minimised: a pill in the dock's row (unit 2.14), next to the JustCall pill. */}
      {minimised && pills
        ? createPortal(
            <button
              ref={pillRef}
              type="button"
              onClick={() => onChange({ minimised: false, focusKey: compose.focusKey + 1 })}
              aria-label={`${title} (minimised): open`}
              data-email-pill={phase.kind}
              className={PILL_CLASS}
            >
              <Dot compose={compose} />
              <span className="shrink-0">{what}</span>
              <span className="truncate font-normal text-copy">{phase.kind === "sending" ? "Sending…" : freeTo && !target.toEmail.trim() ? "New" : draftLabel(target)}</span>
            </button>,
            pills,
          )
        : null}
    </>
  );
}
