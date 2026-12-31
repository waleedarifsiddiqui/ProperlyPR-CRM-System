"use client";

import { useId, useState } from "react";
import { attachEmailAction } from "@/app/actions/review";
import type { EmailReviewView, ReviewItemView } from "@/lib/import-types";
import { senderLine } from "@/lib/mailbox";
import { formatEastern } from "@/lib/tasks";
import { useLocalChanges } from "@/components/workspace/live";
import { AttachSearch, type RunReviewAction } from "./call-review-item";

const button =
  "min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const primary = "min-h-10 rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet disabled:opacity-60";

/**
 * An email to hunza.k@properlypr.com that matched no lead, or several
 * (`email_unmatched`, unit 5.4; docs/done/email-replies.md rule 3). Admins
 * only (src/server/review.ts; the server checks again on every action).
 *
 * - Attach: one of the leads that have the sender's address, or any
 *   organization found by search. The email goes on that lead's timeline,
 *   its rep is notified, and later emails in the same Gmail thread go there
 *   by themselves.
 * - Dismiss: Mark resolved. The email's text is deleted from the CRM.
 */
export function EmailReviewItem({
  item,
  email,
  busy,
  run,
  onResolve,
}: {
  item: ReviewItemView;
  email: EmailReviewView;
  busy: boolean;
  run: RunReviewAction;
  onResolve: () => void;
}) {
  const [searching, setSearching] = useState(false);
  const local = useLocalChanges();
  const id = useId();
  const from = senderLine(email.fromName, email.fromEmail);
  const title = `Email from ${from}: '${email.subject || "(no subject)"}'`;

  const attach = (leadId: string, name: string) =>
    run(
      item,
      () => attachEmailAction(item.id, leadId),
      (data) => {
        if (data.lead) local.apply(data.lead);
        return `Attached the email to ${name}. Later emails in that thread go there too.`;
      },
    );

  return (
    <li id={`review-item-${item.id}`} data-review-item={item.id} data-email-item={email.receivedId} className="scroll-mt-24 px-4 py-3">
      <p className="font-semibold wrap-break-word" id={`${id}-title`}>
        {title}
      </p>
      <p className="mt-0.5 text-xs text-copy">
        Received {formatEastern(email.receivedAt)}
        {email.replyToEmail && email.replyToEmail !== email.fromEmail ? `. Replies go to ${email.replyToEmail}` : ""}
      </p>
      {email.snippet ? (
        <p className="mt-1 rounded-chip bg-pad px-3 py-2 text-[0.9375rem] leading-relaxed wrap-break-word whitespace-pre-line" data-email-snippet>
          {email.snippet}
        </p>
      ) : null}
      {email.attachmentNames.length ? (
        <p className="mt-1 text-sm text-copy wrap-break-word">Attachments: {email.attachmentNames.join(", ")}</p>
      ) : null}

      {email.candidates.length ? (
        <section className="mt-3 min-w-0" aria-label="Leads with this address">
          <p className="text-sm font-semibold">Leads with this address</p>
          <ul className="mt-1 divide-y divide-ruling rounded-panel border border-ruling">
            {email.candidates.map((c) => (
              <li key={c.leadId} className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between" data-candidate={c.leadId}>
                <div className="min-w-0">
                  <p className="font-semibold wrap-break-word">{c.organizationName}</p>
                  <p className="mt-0.5 text-sm text-copy">{c.assignedRepName ? `Assigned to ${c.assignedRepName}` : "Unassigned"}</p>
                </div>
                <button
                  type="button"
                  className={`${primary} shrink-0`}
                  disabled={busy}
                  onClick={() => attach(c.leadId, c.organizationName)}
                  aria-label={`Attach to ${c.organizationName}`}
                >
                  Attach
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-labelledby={`${id}-title`}>
        <button
          type="button"
          className={email.candidates.length ? button : primary}
          disabled={busy}
          aria-expanded={searching}
          onClick={() => setSearching((v) => !v)}
        >
          {email.candidates.length ? "Another organization" : "Attach to lead"}
        </button>
        <button type="button" className={button} disabled={busy} onClick={onResolve} aria-label={`Dismiss: ${title}`}>
          Dismiss
        </button>
      </div>
      <p className="mt-1 text-xs text-copy">Dismissing deletes the email&apos;s text from the CRM. It stays in Gmail.</p>

      {searching ? (
        <AttachSearch
          disabled={busy}
          label="Search organizations to attach the email to"
          onAttach={(lead) => attach(lead.id, lead.organizationName)}
        />
      ) : null}
    </li>
  );
}
