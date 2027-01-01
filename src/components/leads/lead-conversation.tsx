"use client";

import { startTransition, useEffect, useRef, useState } from "react";
import { refreshConversationAction } from "@/app/actions/instantly-replies";
import { refreshWaitText } from "@/lib/conversation-cooldown";
import { messageHeading, replySubject, type ConversationMessage, type LeadConversation } from "@/lib/instantly-replies";
import { formatEasternMoment } from "@/lib/time";
import { useEmailComposer } from "@/components/email/email-composer";
import { useConversationChanges, useLeadChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";

/**
 * A lead's Instantly conversation (unit 2.9; docs/done/email.md rule 2,
 * docs/done/instantly.md): the campaign emails Instantly sent the lead, the
 * lead's replies and the replies sent back, oldest first and newest last,
 * each with who sent it, the campaign mailbox, when (US Eastern) and the
 * subject. A reply's quoted earlier email is folded away.
 *
 * "Reply" on a received email opens the workspace's compose panel in its
 * Instantly mode (`useEmailComposer`, `target.reply`): from the campaign
 * mailbox, to the address in the conversation. It shows only when the server
 * said this person may reply now (`canReply`); the server checks everything
 * again when the reply is sent, so hiding it is not the gate. A lead nobody
 * may email says why instead.
 *
 * "Check Instantly" reads the conversation from Instantly again (for a reply
 * whose copy couldn't be read when it arrived, or replies from before this
 * screen existed). The server allows each person one check per lead per 30 s
 * and ten a minute (unit 2.13); a refused check turns the button into
 * "Check again in 18 s", counting down, and a toast says why.
 *
 * Fetches GET /api/leads/[id]/conversation, and again when the lead changes or
 * a conversation is stored for it (`conversation.changed`), on any screen.
 */

type Load = { state: "loading" } | { state: "ready"; data: LeadConversation } | { state: "error" };

export function LeadConversationLoader({
  leadId,
  organizationName,
  toName,
  headingLevel = 2,
  readOnly = false,
}: {
  leadId: string;
  organizationName: string;
  toName: string | null;
  /** h2 on the record, h3 in the slide-over. */
  headingLevel?: 2 | 3;
  /** Unit 3.5: a rep who sees the lead only through a mention: no "Check Instantly" (the server refuses it too). */
  readOnly?: boolean;
}) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    fetch(`/api/leads/${encodeURIComponent(leadId)}/conversation`, { cache: "no-store" })
      .then(async (response) => (response.ok ? ({ state: "ready", data: (await response.json()) as LeadConversation } as const) : null))
      .catch(() => null)
      .then((next) => {
        if (!current) return;
        // Keep what is shown if a background reload fails.
        setLoad((previous) => next ?? (previous.state === "ready" ? previous : { state: "error" }));
      });
    return () => {
      current = false;
    };
  }, [leadId, reload]);

  useLeadChanges((event) => {
    if (event.lead.id === leadId) setReload((n) => n + 1);
  });
  useConversationChanges((event) => {
    if (event.leadId === leadId) setReload((n) => n + 1);
  });

  if (load.state === "loading") return null;
  if (load.state === "error") {
    return (
      <p className="text-sm text-copy" data-lead-conversation-error>
        The Instantly conversation couldn&apos;t be loaded.{" "}
        <button type="button" className="font-semibold underline underline-offset-2" onClick={() => setReload((n) => n + 1)}>
          Try again
        </button>
      </p>
    );
  }
  // Nothing to show and nothing to do: no section at all (most leads were never in a campaign).
  if (load.data.messages.length === 0 && !load.data.configured) return null;
  return (
    <LeadConversationPanel
      data={load.data}
      organizationName={organizationName}
      toName={toName}
      headingLevel={headingLevel}
      readOnly={readOnly}
      onRefreshed={() => setReload((n) => n + 1)}
    />
  );
}

function LeadConversationPanel({
  data,
  organizationName,
  toName,
  headingLevel,
  readOnly,
  onRefreshed,
}: {
  data: LeadConversation;
  organizationName: string;
  toName: string | null;
  headingLevel: 2 | 3;
  readOnly: boolean;
  onRefreshed: () => void;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const headingId = `lead-conversation-${data.leadId}`;
  const toast = useToast();
  const [checking, setChecking] = useState(false);
  const wait = useCountdown();

  const check = () => {
    setChecking(true);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof refreshConversationAction>>;
      try {
        result = await refreshConversationAction(data.leadId);
      } catch {
        result = { ok: false, error: "Instantly couldn't be read. Check your connection and try again." };
      }
      setChecking(false);
      if (!result.ok) {
        // Unit 2.13: the server's cooldown. The button counts down; the toast says why.
        if ("retryAfterSeconds" in result) {
          wait.start(result.retryAfterSeconds);
          toast({ message: result.reason });
          return;
        }
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({
        message:
          result.data.messages === 0
            ? "Instantly has no emails with this lead in the campaigns you can see."
            : result.data.added === 0
              ? "The conversation is up to date with Instantly."
              : `${result.data.added} ${result.data.added === 1 ? "email" : "emails"} from Instantly added.`,
      });
      onRefreshed();
    });
  };

  return (
    <section aria-labelledby={headingId} data-lead-conversation={data.leadId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Heading id={headingId} className={headingLevel === 2 ? "text-lg font-bold" : "text-sm font-semibold text-copy"}>
          Instantly conversation
        </Heading>
        {data.configured && !readOnly ? (
          <button
            type="button"
            onClick={check}
            disabled={checking || wait.seconds > 0}
            data-conversation-check
            data-conversation-wait={wait.seconds > 0 ? wait.seconds : undefined}
            className="inline-flex min-h-10 items-center rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-wash disabled:opacity-50"
          >
            {checking ? "Checking Instantly…" : wait.seconds > 0 ? refreshWaitText(wait.seconds) : "Check Instantly"}
          </button>
        ) : null}
      </div>
      {data.blocked && data.messages.length > 0 ? (
        <p className="mt-1 text-sm font-semibold text-stop wrap-break-word" data-conversation-blocked>
          No replies from the CRM: {data.blocked}
        </p>
      ) : null}
      {data.messages.length === 0 ? (
        <p className="mt-2 text-[0.9375rem] text-copy">
          No campaign emails with this lead yet. Replies to Instantly campaigns appear here.
        </p>
      ) : (
        <>
          {data.more ? <p className="mt-2 text-sm text-copy">Showing the latest {data.messages.length} emails.</p> : null}
          <ol aria-label="Instantly conversation with this lead" className="mt-2 space-y-2">
            {data.messages.map((message) => (
              <MessageEntry
                key={message.id}
                message={message}
                leadId={data.leadId}
                organizationName={organizationName}
                toName={toName}
              />
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/**
 * A countdown in whole seconds (unit 2.13): `start(18)` makes `seconds` 18,
 * then 17, … down to 0. Ticks a few times a second so it never shows a second
 * too many after the browser throttled a timer.
 */
function useCountdown(): { seconds: number; start: (seconds: number) => void } {
  const [until, setUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (until === null) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) setUntil(null);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  const seconds = until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
  return {
    seconds,
    start: (wait: number) => {
      const t = Date.now();
      setNow(t);
      setUntil(t + Math.max(1, wait) * 1000);
    },
  };
}

function MessageEntry({
  message,
  leadId,
  organizationName,
  toName,
}: {
  message: ConversationMessage;
  leadId: string;
  organizationName: string;
  toName: string | null;
}) {
  const composer = useEmailComposer();
  const ref = useRef<HTMLButtonElement>(null);
  const incoming = message.direction === "in";
  const from = incoming ? message.fromEmail : message.mailbox ?? message.fromEmail;
  const to = incoming ? message.mailbox ?? message.toEmail : message.toEmail;
  return (
    <li
      className={`min-w-0 rounded-panel border px-3 py-2.5 ${incoming ? "border-ruling bg-sheet" : "border-transparent bg-pad"}`}
      data-conversation-message={message.id}
      data-conversation-kind={message.kind}
    >
      <p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 font-semibold break-all" data-message-field="heading">
          {messageHeading(message)}
        </span>
        <span className="text-sm text-copy" data-message-field="when">
          {formatEasternMoment(message.at)}
        </span>
      </p>
      <p className="mt-0.5 text-sm text-copy break-all" data-message-field="addresses">
        {from ? `From ${from}` : null}
        {from && to ? " to " : null}
        {to ? (from ? to : `To ${to}`) : null}
      </p>
      {message.campaignName ? (
        <p className="text-sm text-copy wrap-break-word" data-message-field="campaign">
          Campaign “{message.campaignName}”
        </p>
      ) : null}
      {message.subject ? (
        <p className="mt-1.5 font-semibold wrap-break-word" data-message-field="subject">
          {message.subject}
        </p>
      ) : null}
      {message.text ? (
        <p className="mt-1 text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-line" data-message-field="text">
          {message.text}
        </p>
      ) : (
        <p className="mt-1 text-sm text-copy">No text.</p>
      )}
      {message.quoted ? (
        <details className="mt-1.5" data-message-field="quoted">
          <summary className="inline-flex min-h-10 cursor-pointer items-center text-sm font-semibold underline-offset-2 hover:underline">
            Earlier email quoted
          </summary>
          <p className="mt-1 border-l-2 border-ruling pl-3 text-sm text-copy wrap-break-word whitespace-pre-line">{message.quoted}</p>
        </details>
      ) : null}
      {message.partial ? (
        <p className="mt-1.5 text-xs text-copy" data-message-field="partial">
          From Instantly&apos;s notification; Instantly&apos;s own copy hasn&apos;t been read yet.
        </p>
      ) : null}
      {message.canReply && composer && message.fromEmail && message.mailbox ? (
        <button
          ref={ref}
          type="button"
          data-conversation-reply={message.id}
          onClick={() => {
            ref.current?.closest("dialog")?.close();
            composer.open({
              leadId,
              organizationName,
              toName,
              toEmail: message.fromEmail!,
              reply: {
                messageId: message.id,
                subject: replySubject(message.subject),
                fromMailbox: message.mailbox!,
                campaignName: message.campaignName,
              },
            });
          }}
          className="mt-2 inline-flex min-h-10 items-center gap-2 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <path d="M6.5 4 2.5 8l4 4" />
            <path d="M3 8h6.5a4 4 0 0 1 4 4v1" />
          </svg>
          Reply
        </button>
      ) : null}
    </li>
  );
}
