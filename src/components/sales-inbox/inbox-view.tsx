"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import type { TeamMember } from "@/lib/lead-types";
import {
  formatEasternShort,
  hasInboxFilters,
  INBOX_MAX,
  INBOX_PAGE_SIZE,
  inboxHref,
  UNASSIGNED,
  type InboxEmail,
  type InboxEmailDetail,
  type InboxList,
  type InboxQuery,
} from "@/lib/sales-inbox";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { DateFilter } from "@/components/calls/calls-list";
import { FilterMenu, SearchBox } from "@/components/leads/filter-bar";
import { AnsweredChip, InboxEmailPane, PaperclipIcon } from "./inbox-email";

/**
 * The Sales inbox's list and open email (unit 5.1; done rules
 * inbox-templates.md 1, 2 and 4). Received emails on leads the person may
 * see, newest first: unread ones (for this person) tinted with a bar and the
 * sender in bold; the sender, the subject, the first line, the lead and its
 * rep, "Answered" once a reply went in the thread. Search (sender and
 * subject) and the filters (unanswered, rep, date in US Eastern) live in the URL.
 *
 * Wide screens: the list on the left and the open email beside it. Phones:
 * one at a time; the open email has "Back to the inbox". Nothing scrolls
 * sideways: every long name, address and subject wraps or is cut with an
 * ellipsis inside its row.
 */
export function InboxView({
  inbox,
  query,
  team,
  viewerId,
  admin,
  open,
}: {
  inbox: InboxList;
  query: InboxQuery;
  team: TeamMember[];
  viewerId: string;
  admin: boolean;
  /** The email in `query.email`, or null (none asked for, or not in this person's inbox). */
  open: InboxEmailDetail | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const go = (patch: Partial<InboxQuery>) =>
    startTransition(() => router.replace(inboxHref({ ...query, limit: INBOX_PAGE_SIZE, ...patch }), { scroll: false }));
  const emailOpen = query.email !== null;
  const filtered = hasInboxFilters(query);

  // Admins: any rep or unassigned. Reps see their own and unassigned leads, so those are the choices.
  const repOptions = admin
    ? [{ value: UNASSIGNED, label: "Unassigned" }, ...team.map((t) => ({ value: t.id, label: t.name }))]
    : [
        { value: viewerId, label: "My leads" },
        { value: UNASSIGNED, label: "Unassigned" },
      ];
  const repSummary = query.rep ? (repOptions.find((o) => o.value === query.rep)?.label ?? "Someone") : null;
  const clear = () => go({ q: "", unanswered: false, rep: null, from: null, to: null });

  return (
    <div className="mt-4">
      <div className={emailOpen ? "max-lg:hidden" : ""}>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" data-tour="inbox-filters">
          <SearchBox value={query.q} onSearch={(q) => go({ q })} label="Search sender and subject" placeholder="Search sender, subject" />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={query.unanswered}
              data-filter="unanswered"
              onClick={() => go({ unanswered: !query.unanswered })}
              className={[
                "inline-flex min-h-10 items-center gap-1.5 rounded-chip border px-3 text-sm",
                query.unanswered ? "border-carbon bg-carbon font-semibold text-sheet" : "border-ruling bg-sheet hover:border-copy",
              ].join(" ")}
            >
              Unanswered
            </button>
            <FilterMenu
              label="Rep"
              summary={repSummary}
              options={repOptions}
              selected={query.rep ? [query.rep] : []}
              onChange={(values) => go({ rep: values[0] ?? null })}
              single
            />
            <DateFilter
              from={query.from}
              to={query.to}
              onChange={(from, to) => go({ from, to })}
              hint="Emails received on these days, US Eastern time (ET)."
            />
            {filtered ? (
              <button
                type="button"
                onClick={clear}
                className="min-h-10 rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
              >
                Clear filters
              </button>
            ) : null}
          </div>
        </div>
        <p className="mt-3 text-sm text-copy" aria-live="polite" data-inbox-summary>
          {inbox.total === 0
            ? filtered
              ? "No emails match."
              : "No emails yet."
            : `${inbox.total} ${inbox.total === 1 ? "email" : "emails"}${filtered ? " match" : ""}, ${inbox.unread} unread in your inbox.`}
        </p>
      </div>

      {/* minmax(0, …) columns and min-w-0: a long subject is cut with an ellipsis instead of widening the page. */}
      <div
        className={`mt-3 grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:items-start ${pending ? "opacity-70" : ""}`}
        aria-busy={pending}
      >
        <section aria-label="Emails" className={`min-w-0 ${emailOpen ? "max-lg:hidden" : ""}`} data-tour="inbox-emails">
          {inbox.emails.length === 0 ? (
            <EmptyInbox filtered={filtered} onClear={clear} />
          ) : (
            <ul aria-label="Emails, newest first" className="divide-y divide-ruling overflow-hidden rounded-panel bg-sheet" data-inbox-list>
              {inbox.emails.map((email) => (
                <InboxRow key={email.id} email={email} href={inboxHref({ ...query, email: email.id })} selected={email.id === query.email} />
              ))}
            </ul>
          )}
          {inbox.total > inbox.emails.length ? (
            inbox.limit < INBOX_MAX ? (
              <Link
                href={inboxHref({ ...query, limit: inbox.limit + INBOX_PAGE_SIZE })}
                scroll={false}
                prefetch={false}
                className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold underline-offset-2 hover:underline"
                data-inbox-more
              >
                Show {Math.min(INBOX_PAGE_SIZE, inbox.total - inbox.emails.length)} more
              </Link>
            ) : (
              <p className="mt-3 text-sm text-copy">
                Showing the newest {INBOX_MAX.toLocaleString("en-US")}. Search or filter by date to find older emails.
              </p>
            )
          ) : null}
        </section>

        <section aria-label="Open email" className={`min-w-0 ${emailOpen ? "" : "max-lg:hidden"}`}>
          {open ? (
            <InboxEmailPane key={open.id} email={open} backHref={inboxHref({ ...query, email: null })} />
          ) : emailOpen ? (
            <div className="rounded-panel bg-sheet p-5" data-inbox-email-missing>
              <Link href={inboxHref({ ...query, email: null })} className="inline-flex min-h-10 items-center text-sm font-semibold underline-offset-2 hover:underline lg:hidden">
                Back to the inbox
              </Link>
              <p className="font-semibold">That email isn&apos;t in your inbox.</p>
              <p className="mt-1 text-[0.9375rem] text-copy">Its lead may be another rep&apos;s now, or in Trash.</p>
            </div>
          ) : (
            <div className="rounded-panel border border-dashed border-ruling px-5 py-10 text-center text-[0.9375rem] text-copy">
              Choose an email to read the whole thread, reply, or open its lead.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function InboxRow({ email, href, selected }: { email: InboxEmail; href: string; selected: boolean }) {
  const sender = email.fromName?.trim() || email.fromEmail;
  const tone = selected ? "bg-wash" : email.read ? "" : "bg-slip-wash";
  const bar = email.read ? "" : "shadow-[inset_3px_0_0_var(--color-slip)]";
  return (
    <li className={`${tone} ${bar}`} data-inbox-email={email.id} data-read={email.read ? "true" : "false"} data-answered={email.answered ? "true" : "false"}>
      <Link href={href} prefetch={false} aria-current={selected ? "true" : undefined} className="block px-4 py-3 hover:bg-pad">
        <span className="flex items-baseline justify-between gap-3">
          <span className={`min-w-0 truncate ${email.read ? "font-semibold" : "font-bold"}`} data-inbox-sender>
            {email.read ? null : <span className="sr-only">Unread: </span>}
            {sender}
          </span>
          <time dateTime={email.receivedAt} className="shrink-0 text-xs text-copy">
            {formatEasternShort(email.receivedAt)}
          </time>
        </span>
        <span className={`block truncate text-[0.9375rem] ${email.read ? "" : "font-semibold"}`} data-inbox-subject>
          {email.subject || "(no subject)"}
        </span>
        {email.firstLine ? (
          <span className="block truncate text-sm text-copy" data-inbox-first-line>
            {email.firstLine}
          </span>
        ) : null}
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="min-w-0 font-semibold wrap-break-word text-carbon" data-inbox-lead>
            {email.lead.organizationName}
          </span>
          <span className="text-copy" data-inbox-rep>
            {email.lead.assignedRepName ?? "Unassigned"}
          </span>
          {email.answered ? <AnsweredChip /> : null}
          {email.attachmentCount ? (
            <span className="inline-flex items-center gap-1 text-copy">
              <PaperclipIcon />
              <span className="sr-only">{email.attachmentCount === 1 ? "1 attachment" : `${email.attachmentCount} attachments`}</span>
            </span>
          ) : null}
        </span>
      </Link>
    </li>
  );
}

function EmptyInbox({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="rounded-panel bg-sheet px-5 py-6" data-inbox-empty>
      {filtered ? (
        <>
          <p className="font-semibold">No emails match these filters.</p>
          <button type="button" onClick={onClear} className="mt-2 min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:border-copy">
            Clear filters
          </button>
        </>
      ) : (
        <>
          <p className="font-semibold">No replies yet.</p>
          <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
            When a lead writes to {SHARED_SENDER_EMAIL}, the email shows here within about a minute, and on the lead&apos;s timeline.
          </p>
        </>
      )}
    </div>
  );
}
