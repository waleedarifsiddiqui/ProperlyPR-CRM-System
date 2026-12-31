"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { markInboxEmailReadAction, markInboxEmailUnreadAction } from "@/app/actions/sales-inbox";
import { senderLine } from "@/lib/mailbox";
import type { InboxEmailDetail, ThreadMessage } from "@/lib/sales-inbox";
import { formatEastern } from "@/lib/tasks";
import { ReplyButton } from "@/components/email/reply-button";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * One email of the Sales inbox, opened (unit 5.1; done rule
 * inbox-templates.md 2): its whole text and attachments' names, whether it
 * was answered, the thread on its lead (oldest first: what the lead sent and
 * what the CRM sent back, in that Gmail thread), and Reply (unit 5.4's: the
 * same compose panel and the same refusals), "Open the lead" (the
 * slide-over) and "Mark unread".
 *
 * Opening it marks it read for this person: once, when it is first shown
 * unread (`markInboxEmailReadAction`; the page refreshes, so the list
 * follows). "Mark unread" undoes that for this person and goes back to the
 * list, so the email doesn't mark itself read again straight away.
 */
export function InboxEmailPane({ email, backHref }: { email: InboxEmailDetail; backHref: string }) {
  const router = useRouter();
  const { openLead } = useWorkspace();
  const hydrated = useHydrated();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const marked = useRef<string | null>(null);

  useEffect(() => {
    if (email.read || marked.current === email.id) return;
    marked.current = email.id;
    void markInboxEmailReadAction(email.id).then((result) => {
      if (!result.ok) setError(result.error);
    });
  }, [email.id, email.read]);

  const markUnread = () =>
    startTransition(async () => {
      setError(null);
      const result = await markInboxEmailUnreadAction(email.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      marked.current = null;
      router.push(backHref, { scroll: false });
    });

  const others = email.thread.filter((m) => !m.current);
  const lead = email.lead;

  return (
    <article className="rounded-panel bg-sheet p-4 sm:p-5" aria-labelledby={`inbox-email-${email.id}`} data-inbox-open={email.id}>
      <Link href={backHref} scroll={false} className="-mt-1 mb-2 inline-flex min-h-10 items-center gap-1.5 text-sm font-semibold underline-offset-2 hover:underline lg:hidden" data-inbox-back>
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 3.5 5.5 8l4.5 4.5" />
        </svg>
        Back to the inbox
      </Link>

      <h2 id={`inbox-email-${email.id}`} className="text-xl leading-snug font-bold wrap-break-word" data-inbox-open-subject>
        {email.subject || "(no subject)"}
      </h2>
      <p className="mt-1 text-[0.9375rem] wrap-break-word" data-inbox-open-from>
        From {senderLine(email.fromName, email.fromEmail)}
      </p>
      <p className="mt-0.5 text-sm text-copy">
        Received <time dateTime={email.receivedAt}>{formatEastern(email.receivedAt)}</time>
        {email.replyToEmail && email.replyToEmail.toLowerCase() !== email.fromEmail.toLowerCase() ? `. Replies go to ${email.replyToEmail}` : ""}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-y border-ruling py-2.5 text-sm">
        <span className="min-w-0 wrap-break-word">
          <span className="font-semibold" data-inbox-open-lead>
            {lead.organizationName}
          </span>
          <span className="text-copy">{lead.assignedRepName ? `, ${lead.assignedRepName}'s lead` : ", unassigned"}</span>
        </span>
        <span className={email.answered ? "text-carbon" : "font-semibold text-slip"} data-inbox-answered={email.answered ? "true" : "false"}>
          {email.answered && email.answeredAt ? `Answered ${formatEastern(email.answeredAt)}` : "Not answered yet"}
        </span>
      </div>

      {/* Inert until hydrated: a tap before then would be lost without a word. */}
      <div className="mt-3 flex flex-wrap items-start gap-2" inert={!hydrated} data-inbox-actions>
        <ReplyButton
          lead={{
            id: lead.id,
            organizationName: lead.organizationName,
            outreachBlock: lead.outreachBlock,
            emailAllowed: lead.emailAllowed,
            doNotEmail: lead.doNotEmail,
            canEdit: lead.canEdit,
          }}
          email={{ id: email.id, fromName: email.fromName, fromEmail: email.fromEmail, subject: email.subject }}
        />
        <button type="button" onClick={() => openLead(lead.id)} className={SECONDARY} data-inbox-open-lead-button>
          Open the lead
        </button>
        <button type="button" onClick={markUnread} disabled={pending} className={SECONDARY} data-inbox-mark-unread>
          Mark unread
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm font-semibold text-stop">
          {error}
        </p>
      ) : null}

      <div className="mt-4 rounded-chip bg-pad px-3 py-3" data-inbox-open-body>
        {email.text.trim() ? (
          <p className="text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-line" data-inbox-open-text>
            {email.text.trim()}
          </p>
        ) : (
          <p className="text-sm text-copy">The email had no text.</p>
        )}
        {email.attachmentNames.length ? (
          <p className="mt-2 text-sm text-copy wrap-break-word" data-inbox-open-attachments>
            Attachments (not kept in the CRM; open them in Gmail): {email.attachmentNames.join(", ")}
          </p>
        ) : null}
      </div>

      <section aria-labelledby={`inbox-thread-${email.id}`} className="mt-5" data-inbox-thread>
        <h3 id={`inbox-thread-${email.id}`} className="text-base font-bold">
          The thread on this lead
        </h3>
        {others.length === 0 ? (
          <p className="mt-1 text-sm text-copy">Nothing else in this thread on this lead yet.</p>
        ) : (
          <ol aria-label="Thread, oldest first" className="mt-2 space-y-2">
            {email.thread.map((message) => (
              <ThreadItem key={`${message.kind}-${message.id}`} message={message} />
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}

const SECONDARY =
  "inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";

/** Past this many characters a message in the thread starts folded. */
const FOLD_AT = 500;

/**
 * One message of the thread: received ones ruled in the accent colour, sent
 * ones in ink, so who said what reads down the left edge. The open email is
 * shown above in full, so here it is only named.
 */
function ThreadItem({ message }: { message: ThreadMessage }) {
  const [unfolded, setUnfolded] = useState(false);
  const text = message.text?.trim() ?? "";
  const long = text.length > FOLD_AT;
  const shown = long && !unfolded ? `${text.slice(0, FOLD_AT).trimEnd()}…` : text;
  const rule = message.kind === "received" ? "border-slip" : "border-carbon";
  return (
    <li className={`border-l-[3px] ${rule} py-1 pl-3`} data-thread-message={message.kind} data-thread-current={message.current ? "true" : undefined}>
      <p className="text-sm wrap-break-word">
        <span className="font-semibold">
          {message.kind === "received" ? message.from : `Sent by ${message.sentByName ?? "someone"} from the CRM`}
        </span>
        <span className="text-copy">, {formatEastern(message.at)}</span>
      </p>
      <p className="text-sm wrap-break-word text-copy">{message.subject || "(no subject)"}</p>
      {message.current ? (
        <p className="mt-0.5 text-sm font-semibold text-copy">This email, shown above.</p>
      ) : text ? (
        <>
          <p className="mt-1 text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-line">{shown}</p>
          {long ? (
            <button
              type="button"
              onClick={() => setUnfolded((v) => !v)}
              aria-expanded={unfolded}
              className="mt-0.5 min-h-10 text-sm font-semibold text-copy underline underline-offset-2 hover:text-carbon"
            >
              {unfolded ? "Show less" : "Show the whole email"}
            </button>
          ) : null}
        </>
      ) : (
        <p className="mt-0.5 text-sm text-copy">{message.kind === "sent" ? "Its text wasn't kept (sent before the CRM kept email text)." : "The email had no text."}</p>
      )}
      {message.attachmentNames.length && !message.current ? (
        <p className="mt-0.5 text-sm text-copy wrap-break-word">Attachments: {message.attachmentNames.join(", ")}</p>
      ) : null}
    </li>
  );
}

/** "Answered" on a list row: a reply went from the CRM in the email's thread after it arrived. */
export function AnsweredChip() {
  return (
    <span className="inline-flex items-center gap-1 rounded-chip border border-ruling bg-sheet px-1.5 py-0.5 font-semibold text-copy" data-inbox-answered-chip>
      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6.5 4 2.5 8l4 4" />
        <path d="M2.5 8h7a4 4 0 0 1 4 4v.5" />
      </svg>
      Answered
    </span>
  );
}

export function PaperclipIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 7.5 8 12.5a3 3 0 0 1-4.2-4.2l5.3-5.3a2 2 0 0 1 2.8 2.8L6.6 11a1 1 0 0 1-1.4-1.4L10 4.8" />
    </svg>
  );
}

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
