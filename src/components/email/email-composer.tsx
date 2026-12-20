"use client";

import { createContext, startTransition, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { emailComposeInfoAction, sendLeadEmailAction } from "@/app/actions/email";
import { instantlyReplyInfoAction, sendInstantlyReplyAction } from "@/app/actions/instantly-replies";
import {
  BODY_MAX,
  checkDraft,
  GMAIL_CONNECT_RESULTS,
  GMAIL_RESULT_COOKIE,
  readConnectResult,
  SUBJECT_MAX,
  type ComposeInfo,
  type SendRefusal,
} from "@/lib/email";
import type { InstantlyReplyInfo } from "@/lib/instantly-replies";
import { useToast } from "@/components/workspace/toasts";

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
 * what it may do (`emailComposeInfoAction`): from and to, whether the person
 * has connected their Gmail, and why the server would refuse (do not call,
 * do not email, ...). Sending is `sendLeadEmailAction`; the server checks
 * everything again under the lead's lock, so nothing here is the gate.
 *
 * The first send: without a connection the main button says "Connect
 * Google". The draft is kept in this tab's sessionStorage, the browser goes
 * to Google's consent screen (through /api/gmail/connect) and comes back to
 * the same page, with the result in a short-lived cookie
 * (`GMAIL_RESULT_COOKIE`); the panel opens again with the draft and says how
 * it went. It never sends by itself: the person presses Send.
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
 */

export interface ComposeTarget {
  leadId: string;
  organizationName: string;
  toName: string | null;
  toEmail: string;
  /** Unit 2.9: answering a received Instantly email instead of a new email from the person's Gmail. */
  reply?: {
    messageId: string;
    subject: string;
    fromMailbox: string;
    campaignName: string | null;
  };
}

/** The same draft: the same lead, and the same email answered (or none). */
function sameTarget(a: ComposeTarget, b: ComposeTarget): boolean {
  return a.leadId === b.leadId && (a.reply?.messageId ?? null) === (b.reply?.messageId ?? null);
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

/** Something typed that would be lost: a body, or a subject other than the one it started with. */
function isDirty(compose: { subject: string; body: string; initialSubject: string }): boolean {
  return Boolean(compose.body.trim() || (compose.subject.trim() && compose.subject.trim() !== compose.initialSubject.trim()));
}

/** What "Email" uses: one per workspace, never replaced. */
export class ComposerStore {
  private opener: (target: ComposeTarget) => void = () => {};

  setOpener(opener: (target: ComposeTarget) => void) {
    this.opener = opener;
  }

  /** Opens the panel for this lead (or brings back the unfinished draft to another lead, and says so). */
  open(target: ComposeTarget) {
    this.opener(target);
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
    if (!draft?.target?.leadId || Date.now() - draft.savedAt > DRAFT_TTL_MS) return null;
    return { ...draft, subject: String(draft.subject ?? ""), body: String(draft.body ?? "") };
  } catch {
    return null;
  }
}

type Phase =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "sending" }
  | { kind: "connecting" }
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
  subject: string;
  body: string;
  phase: Phase;
  /** A note from the trip to Google ("Your Gmail is connected…"), good or bad. */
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
        result = await emailComposeInfoAction(target.leadId);
      } catch {
        result = { ok: false, error: "The email couldn't be started. Check your connection and try again." };
      }
      setCompose((current) => {
        if (!current || !sameTarget(current.target, target)) return current;
        if (!result.ok) return { ...current, phase: { kind: "error", message: result.error, refusal: "load" } };
        return { ...current, info: result.data, phase: { kind: "ready" } };
      });
    });
  }, []);

  const begin = useCallback(
    (target: ComposeTarget, draft?: { subject: string; body: string }, notice: Compose["notice"] = null) => {
      const initialSubject = target.reply?.subject ?? "";
      setCompose((current) => ({
        target,
        info: null,
        replyInfo: null,
        sendKey: newSendKey(),
        initialSubject,
        subject: draft?.subject ?? initialSubject,
        body: draft?.body ?? "",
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
    store.setOpener((target) => {
      const current = composeRef.current;
      if (current && sameTarget(current.target, target)) {
        setCompose({ ...current, minimised: false, focusKey: current.focusKey + 1 });
        return;
      }
      if (current && isDirty(current)) {
        // One email at a time: an unfinished draft to someone else comes back first.
        setCompose({ ...current, minimised: false, focusKey: current.focusKey + 1 });
        toast({ message: `Send or discard your email to ${current.target.organizationName} first.`, tone: "error" });
        return;
      }
      begin(target);
    });
    return () => store.setOpener(() => {});
  }, [store, begin, toast]);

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
    toast({
      message: result === "connected" ? "Your Gmail is connected: emails you send from a lead go out from your own mailbox." : text,
      tone: tone === "good" ? "done" : "error",
    });
  }, [begin, toast]);

  const update = useCallback((patch: Partial<Compose>) => setCompose((current) => (current ? { ...current, ...patch } : current)), []);

  const connect = useCallback(() => {
    const current = composeRef.current;
    if (!current) return;
    saveDraft({ target: current.target, subject: current.subject, body: current.body, savedAt: Date.now() });
    update({ phase: { kind: "connecting" }, notice: null });
    const here = `${window.location.pathname}${window.location.search}`;
    // A full page load: the route answers with a redirect to Google, which the client router can't follow.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign(`/api/gmail/connect?returnTo=${encodeURIComponent(here)}`);
  }, [update]);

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

  const send = useCallback(() => {
    const current = composeRef.current;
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
    if (!current.info.connected) {
      connect();
      return;
    }
    const leadId = current.target.leadId;
    update({ phase: { kind: "sending" }, notice: null, confirmDiscard: false });
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof sendLeadEmailAction>>;
      try {
        result = await sendLeadEmailAction(leadId, checked.draft);
      } catch {
        result = { ok: false, error: "The email may not have been sent: the connection dropped. Check your Gmail Sent folder before sending again.", refusal: "error" };
      }
      if (result.ok) {
        setCompose((now) => (now && now.target.leadId === leadId && !now.target.reply ? null : now));
        toast({ message: `Email sent to ${result.data.toEmail} from your Gmail.` });
        return;
      }
      const { error, refusal } = result;
      setCompose((now) => {
        if (!now || now.target.leadId !== leadId || now.target.reply) return now;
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
          onChange={update}
          onSend={send}
          onConnect={connect}
          onRetryLoad={() => {
            update({ phase: { kind: "loading" } });
            load(compose.target);
          }}
          onClose={() => setCompose(null)}
        />
      ) : null}
    </ComposerContext.Provider>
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
  if (phase.kind === "sending") return { text: `Sending from ${info?.fromEmail ?? "your Gmail"}…`, tone: "plain" };
  if (phase.kind === "connecting") return { text: "Opening Google… your draft is kept.", tone: "plain" };
  if (phase.kind === "loading") return { text: "Checking this lead and your Gmail…", tone: "plain" };
  if (info?.blocked) return { text: info.blocked, tone: "bad" };
  if (notice) return { text: notice.text, tone: notice.tone };
  if (info && !info.connected) {
    return {
      text: "The first time, Google asks you once to let the CRM send email as you. The CRM never sees your password and can't read your mail.",
      tone: "plain",
    };
  }
  return { text: "Sends from your own Google Workspace mailbox. A copy goes to your Gmail Sent folder.", tone: "plain" };
}

function ComposePanel({
  compose,
  onChange,
  onSend,
  onConnect,
  onRetryLoad,
  onClose,
}: {
  compose: Compose;
  onChange: (patch: Partial<Compose>) => void;
  onSend: () => void;
  onConnect: () => void;
  onRetryLoad: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const { target, info, replyInfo, phase, minimised } = compose;
  const reply = target.reply ?? null;
  const busy = phase.kind === "sending" || phase.kind === "connecting";
  const loading = phase.kind === "loading" || (phase.kind === "error" && phase.refusal === "load");
  const needsGoogle = !reply && Boolean(info && !info.connected);
  const blocked = Boolean(reply ? replyInfo?.blocked : info?.blocked);
  const dirty = isDirty(compose);
  const line = statusLine(compose);
  const toLabel = (reply ? replyInfo?.toName : info?.toName) ?? target.toName;
  const toEmail = (reply ? replyInfo?.toEmail : info?.toEmail) ?? target.toEmail;
  const what = reply ? "Reply" : "Email";

  // The cursor goes to Subject when the panel opens (or to the message once there is a subject).
  // The fields are disabled while the lead and the Gmail connection load, so this runs again
  // when they become usable (focus on a disabled field does nothing).
  const ready = !loading && !blocked;
  const wasMinimised = useRef(minimised);
  useEffect(() => {
    if (minimised) {
      if (!wasMinimised.current) pillRef.current?.focus();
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
      if (needsGoogle) onConnect();
      else onSend();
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
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        data-email-composer={minimised ? "minimised" : "open"}
        data-email-lead={target.leadId}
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
            {what} to {target.organizationName}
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
          {phase.kind === "error" && phase.refusal === "reconnect" ? (
            <button type="button" onClick={onConnect} className="min-h-9 rounded-chip bg-carbon px-3 font-semibold text-sheet hover:bg-focus">
              Connect Google again
            </button>
          ) : null}
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col"
          aria-label={`${what} to ${target.organizationName}`}
          onSubmit={(event) => {
            event.preventDefault();
            if (needsGoogle) onConnect();
            else onSend();
          }}
        >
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
                  <>
                    {info.fromName ? <span className="font-semibold">{info.fromName}</span> : null}
                    <span className="break-all text-copy">{info.fromEmail}</span>
                    <span
                      className={`rounded-chip px-2 py-0.5 text-xs font-semibold ${info.connected ? "bg-wash text-carbon" : "bg-slip-wash text-carbon"}`}
                      data-email-gmail={info.connected ? "connected" : "not-connected"}
                    >
                      {info.connected ? "Your Gmail" : "Gmail not connected"}
                    </span>
                  </>
                ) : (
                  <span className="block h-4 w-48 max-w-full rounded-chip bg-wash" aria-hidden="true" />
                )}
              </dd>
            </div>
            <div className="flex min-w-0 items-baseline gap-3 px-3 py-2">
              <dt className="w-14 shrink-0 text-sm text-copy">To</dt>
              <dd className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2" data-email-to>
                {toLabel ? <span className="font-semibold">{toLabel}</span> : null}
                <span className="break-all">{toEmail}</span>
                <span className="text-xs text-copy">{reply ? "the address in this conversation" : "the lead's working email"}</span>
              </dd>
            </div>
          </dl>

          <label className="flex min-w-0 items-center gap-3 border-b border-ruling px-3">
            <span className="w-14 shrink-0 text-sm text-copy">Subject</span>
            <input
              ref={subjectRef}
              value={compose.subject}
              onChange={(event) => onChange({ subject: event.target.value, phase: phase.kind === "error" && phase.refusal === "error" ? { kind: "ready" } : phase })}
              maxLength={SUBJECT_MAX}
              readOnly={busy}
              disabled={loading || blocked}
              autoComplete="off"
              className="min-h-11 min-w-0 flex-1 bg-transparent py-2 text-base font-semibold outline-none placeholder:font-normal placeholder:text-copy disabled:opacity-60"
              placeholder="What it's about"
            />
          </label>

          <label className="flex min-h-0 flex-1 flex-col">
            <span className="sr-only">Message</span>
            <textarea
              ref={bodyRef}
              value={compose.body}
              onChange={(event) => onChange({ body: event.target.value, phase: phase.kind === "error" && phase.refusal === "error" ? { kind: "ready" } : phase })}
              maxLength={BODY_MAX}
              readOnly={busy}
              disabled={loading || blocked}
              rows={10}
              className="min-h-48 w-full flex-1 resize-none bg-transparent px-3 py-3 text-base leading-relaxed outline-none placeholder:text-copy disabled:opacity-60 sm:min-h-56"
              placeholder={`Hi${toLabel ? ` ${toLabel.split(" ")[0]}` : ""},`}
            />
          </label>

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

          <div className="flex flex-wrap items-center gap-2 border-t border-ruling px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            <span className="hidden min-w-0 flex-1 text-xs text-copy sm:block">
              {needsGoogle ? "Your draft is kept while Google asks." : "Ctrl+Enter to send · Esc to minimise"}
            </span>
            <span className="min-w-0 flex-1 sm:hidden" />
            <button
              type="button"
              onClick={discard}
              disabled={busy}
              className="min-h-11 rounded-chip px-3 text-sm font-semibold text-copy hover:bg-wash hover:text-carbon disabled:opacity-40"
            >
              Discard
            </button>
            <button
              type="submit"
              disabled={loading || blocked || busy}
              data-email-send={needsGoogle ? "connect" : "send"}
              className="inline-flex min-h-11 items-center gap-2 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus disabled:opacity-50"
            >
              {needsGoogle ? (
                phase.kind === "connecting" ? (
                  "Opening Google…"
                ) : (
                  "Connect Google"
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
          </div>
        </form>
      </section>

      {minimised ? (
        <button
          ref={pillRef}
          type="button"
          onClick={() => onChange({ minimised: false, focusKey: compose.focusKey + 1 })}
          aria-label={`${what} to ${target.organizationName} (minimised): open`}
          data-email-pill={phase.kind}
          className={`fixed right-3 bottom-3 z-[41] inline-flex min-h-11 max-w-[calc(100vw-1.5rem)] animate-rise items-center gap-2 rounded-full border border-ruling bg-sheet px-4 text-sm font-semibold text-carbon shadow-[0_6px_20px_rgb(18_21_49/0.22)] hover:bg-wash ${placement}`}
        >
          <Dot compose={compose} />
          <span>{what}</span>
          <span className="truncate font-normal text-copy">{phase.kind === "sending" ? "Sending…" : target.organizationName}</span>
        </button>
      ) : null}
    </>
  );
}
