"use client";

import Link from "next/link";
import { startTransition, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { markAllNotificationsReadAction, markNotificationReadAction } from "@/app/actions/notifications";
import { markTasksSeenAction } from "@/app/actions/tasks";
import {
  NOTIFICATION_ROW_LIMIT,
  notificationBlockedText,
  notificationByline,
  notificationSubject,
  notificationTitle,
  type LeadNotification,
} from "@/lib/notifications";
import { badgeCount, badgeText, bucketNotifications, overdueFor, type NotificationItem } from "@/lib/task-summary";
import { formatEastern } from "@/lib/tasks";
import { EmailButton } from "@/components/email/email-button";
import { FollowUpChip } from "@/components/leads/follow-up-chip";
import { CallStepChoices } from "@/components/leads/call-step-choices";
import { CallButton } from "@/components/leads/click-to-call";
import { TASK_SECONDARY_BUTTON, useTaskActions } from "@/components/leads/lead-tasks";
import { PausedStepChip } from "@/components/leads/follow-up-paused";
import { RescheduleTask } from "@/components/leads/reschedule-task";
import { useNow } from "@/components/time/use-now";
import { useSetTaskSummary, useTaskSummary } from "@/components/workspace/live";
import { useOnLeadFocusRequest } from "@/components/workspace/lead-focus";
import { ToastOutlet, useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";

/**
 * The notification bell (unit 3.1b; done rule tasks.md 5): in the desktop top
 * bar and in the phone's header, with one number for both, the person's open
 * tasks that are overdue or due today (US Eastern day), plus tasks someone else
 * gave them since they last looked. The number comes from the live stream
 * (`useTaskSummary`): sent when the stream opens and after every change, and
 * recounted at Eastern midnight, so it is right without a refresh. It is
 * drawn only after hydration (null before), like the clocks.
 *
 * Opening it shows the three lists; every row opens its lead in the
 * slide-over. Opening it also marks the new tasks it shows as seen
 * (`markTasksSeenAction`), so the number drops on every screen; they stay
 * under "Assigned to you" until the panel closes.
 *
 * Unit 3.2a (done rules notifications.md 2 and 3): the same bell, no second
 * icon. The number adds the person's unread notifications (`badgeCount`);
 * the panel lists them first, under "Notifications", newest first, unread
 * ones marked. Opening one marks it read (`markNotificationReadAction`) and
 * opens its lead; one whose lead the person can no longer open says why and
 * offers "Mark read" instead. "Mark all read" reads them all. Either way the
 * person's other screens drop the number too, over the stream.
 */
/** Tailwind's `lg` breakpoint, where the phone header gives way to the desktop top bar (as mobile-nav.tsx). */
const DESKTOP_QUERY = "(min-width: 64rem)";

export function NotificationBell({ className = "" }: { className?: string }) {
  const hydrated = useHydrated();
  const summary = useTaskSummary();
  const setSummary = useSetTaskSummary();
  const { openLead } = useWorkspace();
  const clock = useNow();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [open, setOpen] = useState(false);
  // The new tasks the panel showed when it opened: they stay under "Assigned to you" while it is open.
  const [kept, setKept] = useState<NotificationItem[]>([]);

  const count = badgeCount(summary);
  const close = useCallback(() => dialogRef.current?.close(), []);
  // Unit 3.26: a toast's "Open step" (after "No answer" here) opens the lead's slide-over: the panel closes first.
  useOnLeadFocusRequest(close);
  const [readError, setReadError] = useState<string | null>(null);

  const toast = useToast();

  // Unit 3.2a: reading one (or all) returns the new summary for this screen; other screens hear it on the stream.
  // A failure shows in the panel while it is open; after a row closed it to open the lead, as a toast.
  const markRead = (notificationId: string | null) => {
    setReadError(null);
    startTransition(async () => {
      let error: string;
      try {
        const result = notificationId ? await markNotificationReadAction(notificationId) : await markAllNotificationsReadAction();
        if (result.ok) {
          setSummary(result.data);
          return;
        }
        error = result.error;
      } catch {
        error = "Couldn't mark it read. Check your connection and try again.";
      }
      if (dialogRef.current?.open) setReadError(error);
      else toast({ message: error, tone: "error" });
    });
  };
  // A lead opens in the slide-over; a call with no lead is a link to its Review item (rule 8), and an admin's
  // digest line (unit 3.2b) a link to Today filtered to the rep; links navigate by themselves.
  const openNotification = (notification: LeadNotification) => {
    if (!notification.read) markRead(notification.id);
    close();
    // Unit 3.5: a mention is a link to the record, scrolled to the comment; it navigates by itself.
    if (notification.leadId && !notification.href) openLead(notification.leadId);
  };

  // Close if this bell is unmounted, or hidden because the window crossed the
  // desktop width (the phone header and the top bar each hide below or above
  // it): a modal dialog left open inside a hidden parent would block the page.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    return () => dialog?.close();
  }, []);
  useEffect(() => {
    const media = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => dialogRef.current?.close();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onClose = () => {
      setOpen(false);
      setKept([]);
      setReadError(null);
    };
    dialog.addEventListener("close", onClose);
    return () => dialog.removeEventListener("close", onClose);
  }, []);

  const openPanel = () => {
    const fresh = summary?.items.filter((item) => item.isNew) ?? [];
    setKept(fresh);
    setOpen(true);
    dialogRef.current?.showModal();
    if (fresh.length) {
      startTransition(async () => {
        const result = await markTasksSeenAction(fresh.map((item) => item.id));
        if (result.ok) setSummary(result.data);
      });
    }
  };

  // The panel only opens after hydration, when the browser's clock is known.
  const now = useMemo(() => (clock === null ? null : new Date(clock)), [clock]);
  const buckets = useMemo(() => {
    if (!open || !now) return null;
    const live = summary?.items ?? [];
    const ids = new Set(live.map((item) => item.id));
    const items = [...live, ...kept.filter((item) => !ids.has(item.id))];
    return bucketNotifications(items, now, new Set(kept.map((item) => item.id)));
  }, [open, summary, kept, now]);
  const unread = summary?.notifications?.unread ?? 0;
  const tasksCounted = summary?.counts.total ?? 0;
  const label = count
    ? `Notifications: ${[
        unread ? `${unread} unread` : null,
        tasksCounted ? `${tasksCounted} ${tasksCounted === 1 ? "task" : "tasks"} due or new` : null,
      ]
        .filter(Boolean)
        .join(", ")}`
    : "Notifications";
  const notificationList = summary?.notifications?.items ?? [];

  return (
    <>
      <button
        type="button"
        onClick={openPanel}
        // Like Search: a tap before the shell has hydrated would be lost.
        disabled={!hydrated}
        aria-haspopup="dialog"
        aria-label={label}
        data-bell
        data-tour="bell"
        className={`relative inline-flex size-11 shrink-0 items-center justify-center rounded-chip border border-ruling bg-sheet hover:bg-wash disabled:opacity-60 ${className}`}
      >
        <BellIcon />
        {count ? (
          <span
            aria-hidden="true"
            data-bell-count={count}
            className="absolute -top-1.5 -right-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-stop px-1 text-xs leading-none font-bold text-sheet tabular-nums ring-2 ring-sheet"
          >
            {badgeText(count)}
          </span>
        ) : null}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        // A click on the backdrop lands on the <dialog> element itself.
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
        className="fixed top-14 right-2 left-auto m-0 max-h-[min(36rem,calc(100dvh-4.5rem))] w-[min(26rem,calc(100vw-1rem))] max-w-none overflow-y-auto overscroll-contain rounded-panel border border-ruling bg-sheet p-0 text-carbon shadow-lg"
        data-bell-panel
      >
        <div className="sticky top-0 flex items-center justify-between gap-3 border-b border-ruling bg-sheet px-4 py-2">
          <h2 id={titleId} className="text-base font-bold">
            Notifications
          </h2>
          <button type="button" onClick={close} className="min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold">
            Close
          </button>
        </div>
        {buckets && now ? (
          <div className="px-4 pb-3">
            {!summary ? (
              <p className="py-4 text-[0.9375rem] text-copy" data-bell-loading>
                Counting your tasks…
              </p>
            ) : buckets.assigned.length + buckets.overdue.length + buckets.dueToday.length + buckets.paused.length + notificationList.length === 0 ? (
              <p className="py-4 text-[0.9375rem]" data-bell-empty>
                <span className="font-semibold">You&apos;re all caught up.</span>{" "}
                <span className="text-copy">Nothing overdue, nothing due today and nothing new.</span>
              </p>
            ) : null}
            <NotificationList
              items={notificationList}
              unread={unread}
              error={readError}
              onOpen={openNotification}
              onMarkRead={(id) => markRead(id)}
              onMarkAllRead={() => markRead(null)}
            />
            <BellList title="Assigned to you" kind="assigned" items={buckets.assigned} now={now} onOpen={(id) => { close(); openLead(id); }} onClose={close} />
            <BellList title="Overdue" kind="overdue" items={buckets.overdue} now={now} onOpen={(id) => { close(); openLead(id); }} onClose={close} />
            <BellList title="Due today" kind="today" items={buckets.dueToday} now={now} onOpen={(id) => { close(); openLead(id); }} onClose={close} />
            {/* Unit 5.5a (cadences.md 2): follow-up steps paused because the lead replied; listed, not due, not counted. */}
            <BellList title="Paused after a reply" kind="paused" items={buckets.paused} now={now} onOpen={(id) => { close(); openLead(id); }} onClose={close} />
            {/* Unit 5.5a: paused steps are listed but not counted, so they are left out of "Showing N of M". */}
            {summary && summary.items.filter((item) => !item.pausedBy).length < summary.counts.total ? (
              <p className="mt-3 text-sm text-copy">
                Showing {summary.items.filter((item) => !item.pausedBy).length} of {summary.counts.total}. Today lists them all.
              </p>
            ) : null}
            <Link
              href="/today"
              onClick={close}
              className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold underline underline-offset-2"
            >
              All your tasks on Today
            </Link>
          </div>
        ) : null}
        {/* Unit 3.26: the rows act now, so their toasts (with "Open step") show over the open panel, not behind it. */}
        {open ? <ToastOutlet /> : null}
      </dialog>
    </>
  );
}

/**
 * Unit 3.2a: the person's notifications, newest first. Unread ones are
 * marked ("New", a bar and a tint) and read ones are plain. A row whose lead
 * they may open is a button; one they can't says why (rule 2).
 */
function NotificationList({
  items,
  unread,
  error,
  onOpen,
  onMarkRead,
  onMarkAllRead,
}: {
  items: LeadNotification[];
  unread: number;
  error: string | null;
  onOpen: (notification: LeadNotification) => void;
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
}) {
  const id = useId();
  if (!items.length) return null;
  return (
    <section aria-labelledby={id} className="mt-3" data-bell-section="notifications">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 id={id} className="text-sm font-bold text-copy">
          Notifications{unread ? ` (${unread} unread)` : ""}
        </h3>
        {unread ? (
          <button
            type="button"
            onClick={onMarkAllRead}
            className="min-h-10 rounded-chip px-2 text-sm font-semibold underline underline-offset-2 hover:bg-pad"
            data-bell-mark-all-read
          >
            Mark all read
          </button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-sm font-semibold text-stop">
          {error}
        </p>
      ) : null}
      <ul className="mt-1 divide-y divide-ruling border-y border-ruling">
        {items.map((n) => {
          const body = (
            <>
              <span className="flex items-start gap-2">
                <span className={`min-w-0 flex-1 wrap-break-word ${n.read ? "font-medium" : "font-bold"}`}>{notificationTitle(n)}</span>
                {n.read ? null : (
                  <span className="shrink-0 rounded-full bg-slip px-2 py-0.5 text-xs leading-none font-bold text-sheet" data-notification-unread>
                    New
                  </span>
                )}
              </span>
              <span className="block text-sm wrap-break-word text-carbon">{notificationSubject(n)}</span>
              <span className="block text-sm wrap-break-word text-copy" data-notification-byline>
                {notificationByline(n)}
              </span>
            </>
          );
          const tone = n.read ? "" : "bg-slip-wash shadow-[inset_3px_0_0_var(--color-slip)]";
          const label = `${n.read ? "" : "Unread: "}${notificationTitle(n)}, ${notificationSubject(n)}. ${notificationByline(n)}.`;
          const rowClass = "block w-full rounded-chip px-2 py-2.5 text-left hover:bg-pad";
          return (
            <li
              key={n.id}
              data-notification={n.id}
              data-notification-kind={n.kind}
              data-notification-call={n.call ? "true" : undefined}
              data-notification-digest={n.digest ? "true" : undefined}
              data-read={n.read ? "true" : "false"}
              className={tone}
            >
              {n.call ? (
                // Rule 8: a call with no lead opens the Review page for the call.
                <Link href={n.call.reviewHref} onClick={() => onOpen(n)} aria-label={`${label} Open it on Review.`} className={rowClass}>
                  {body}
                </Link>
              ) : n.digest ? (
                // Unit 3.2b (rule 9(b)): an admin's digest line opens Today filtered to the rep.
                <Link href={n.digest.href} onClick={() => onOpen(n)} aria-label={`${label} Open it on Today.`} className={rowClass}>
                  {body}
                </Link>
              ) : n.href && n.canOpen ? (
                // Unit 3.5 (comments.md rule 3): a mention opens the record scrolled to the comment.
                <Link href={n.href} onClick={() => onOpen(n)} aria-label={`${label} Open the comment.`} className={rowClass}>
                  {body}
                </Link>
              ) : n.canOpen ? (
                <button type="button" onClick={() => onOpen(n)} aria-label={`${label} Open the lead.`} className={rowClass}>
                  {body}
                </button>
              ) : (
                <div className="px-2 py-2.5">
                  {body}
                  <span className="mt-0.5 block text-xs text-copy" data-notification-blocked>
                    {notificationBlockedText(n.blocked ?? "another_rep")}
                  </span>
                  {n.read ? null : (
                    <button
                      type="button"
                      onClick={() => onMarkRead(n.id)}
                      className="mt-1 min-h-10 rounded-chip border border-ruling px-3 text-sm font-semibold hover:bg-pad"
                    >
                      Mark read
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {items.length >= NOTIFICATION_ROW_LIMIT ? (
        <p className="mt-2 text-sm text-copy">Showing the newest {NOTIFICATION_ROW_LIMIT}.</p>
      ) : null}
    </section>
  );
}

function BellList({
  title,
  kind,
  items,
  now,
  onOpen,
  onClose,
}: {
  title: string;
  kind: "assigned" | "overdue" | "today" | "paused";
  items: NotificationItem[];
  now: Date;
  onOpen: (leadId: string) => void;
  /** Closes the bell's panel (before "They answered" opens the lead's slide-over). */
  onClose: () => void;
}) {
  const id = useId();
  if (!items.length) return null;
  return (
    <section aria-labelledby={id} className="mt-3" data-bell-section={kind}>
      <h3 id={id} className={`text-sm font-bold ${kind === "overdue" ? "text-stop" : "text-copy"}`}>
        {title} ({items.length})
      </h3>
      <ul className="mt-1 divide-y divide-ruling border-y border-ruling">
        {items.map((item) => {
          const overdue = !item.pausedBy && new Date(item.at).getTime() < now.getTime();
          const body = (
            <>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 font-semibold wrap-break-word" data-bell-item-title>
                  {item.title}
                </span>
                {/* Unit 3.7a-2 (done rule follow-up.md 5): a follow-up step, named for its track and step. */}
                {item.followUp ? <FollowUpChip /> : null}
              </span>
              <span className="block text-sm wrap-break-word text-copy">{item.leadName}</span>
              {item.pausedBy ? (
                <span className="mt-0.5 block text-sm text-copy">
                  <PausedStepChip by={item.pausedBy} /> <span className="whitespace-nowrap">Was due {formatEastern(item.at)}</span>
                </span>
              ) : (
                <span className={`block text-sm ${overdue ? "font-semibold text-stop" : "text-copy"}`}>
                  {overdue ? `Overdue ${overdueFor(item.at, now)} · ` : "Due "}
                  {formatEastern(item.at)}
                </span>
              )}
              {kind === "assigned" && item.fromName ? (
                <span className="block text-sm text-copy">From {item.fromName}</span>
              ) : null}
            </>
          );
          return (
            <li key={item.id} data-bell-item={item.id}>
              {item.canOpen ? (
                <button
                  type="button"
                  onClick={() => onOpen(item.leadId)}
                  className="block w-full rounded-chip px-1 py-2.5 text-left hover:bg-pad"
                >
                  {body}
                </button>
              ) : (
                <div className="px-1 py-2.5">
                  {body}
                  <span className="block text-xs text-copy">This lead is in Trash or now another rep&apos;s; see Today.</span>
                </div>
              )}
              {/* Unit 3.26 (done rule sales-small-fixes.md 4, "the bell can act"): like Today's rows, on a lead the
                  person can open: Call (click-to-call; none without a phone, or for a do-not-call or paused lead),
                  Write email for an email step (the bell closes for the compose panel), "No answer" and "They
                  answered" on a call step (rule 1) or Complete on any other task, and Reschedule (unit 3.21).
                  Run 3: the meeting's invite step offers Prepare invite, a lead with no working email Add email,
                  and a step done only by sending has no Complete (R05). */}
              {item.canOpen ? (
                <div className="flex flex-wrap items-center gap-2 px-1 pb-2.5" data-bell-actions>
                  {item.canEdit ? (
                    <CallButton
                      lead={{ id: item.leadId, organizationName: item.leadName, phone: item.phone ?? null, outreachBlock: item.outreachBlock ?? null }}
                    />
                  ) : null}
                  {item.emailStep ? (
                    <EmailButton
                      lead={{
                        id: item.leadId,
                        organizationName: item.leadName,
                        personName: item.emailStep.toName,
                        workingEmail: item.emailStep.toEmail,
                        publishedEmailCandidate: item.emailStep.publishedEmailCandidate ?? null,
                        outreachBlock: null,
                        emailAllowed: "yes",
                        doNotEmail: false,
                      }}
                      step={{
                        taskId: item.id,
                        title: item.title,
                        ...(item.emailStep.invite ? { invite: true, meetingAt: item.emailStep.meetingAt ?? null, now } : {}),
                      }}
                      aiDraftReady={item.emailStep.aiDraftReady}
                    />
                  ) : null}
                  {item.sendStep ? null : item.callStep && item.canEdit && item.leadStatus ? (
                    <CallStepChoices
                      lead={{ id: item.leadId, organizationName: item.leadName, status: item.leadStatus }}
                      answered="panel"
                      onOpenPanel={onClose}
                    />
                  ) : (
                    <BellComplete item={item} />
                  )}
                  {/* Unit 5.5a: a paused step is resumed first (the server refuses the move too). */}
                  {item.pausedBy ? null : <RescheduleTask task={{ id: item.id, title: item.title, dueAt: item.at }} />}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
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

function BellIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M5 8.5a5 5 0 0 1 10 0v3.2l1.5 2.3h-13L5 11.7z" />
      <path d="M8.2 16.5a2 2 0 0 0 3.6 0" strokeLinecap="round" />
    </svg>
  );
}

/** Unit 3.26: a bell row's Complete (a hand-made task, or a step that isn't only a call); the bell recounts over the stream. */
function BellComplete({ item }: { item: NotificationItem }) {
  const actions = useTaskActions();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        startTransition(async () => {
          await actions.complete({ id: item.id, title: item.title });
          setBusy(false);
        });
      }}
      className={TASK_SECONDARY_BUTTON}
      data-bell-complete
    >
      {busy ? "Completing" : "Complete"}
    </button>
  );
}
