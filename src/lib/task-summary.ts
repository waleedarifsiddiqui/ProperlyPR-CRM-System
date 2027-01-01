import type { LeadSummary } from "./lead-types";
import type { OutreachBlock } from "./outreach";
import type { LeadStatus } from "./status-values";
import type { LeadNotifications } from "./notifications";
import { isTaskDueToday, isTaskOverdue, type TaskView } from "./tasks";
import { addDays, easternDate, easternInstant, nextEasternMidnight } from "./time";

/**
 * Tasks on Today and the notification bell (unit 3.1b; done rules
 * `docs/done/tasks.md` 2 and 5). Pure and safe in the browser: the server
 * (src/server/task-summary.ts) builds the data, the screens group it with
 * these so every screen agrees, and the unit tests run them with a fixed
 * "now".
 *
 * Time (unit 3.15, done rules `docs/done/eastern-times.md`): "overdue" is an
 * instant comparison; "due today" is the US Eastern calendar day
 * (`isTaskOverdue`, `isTaskDueToday` from 3.1a). The device's zone never
 * changes what a list contains.
 */

// --- The bell ---------------------------------------------------------------------

/**
 * One task row of the bell's panel (`kind: "task"`). Unit 3.2a's
 * notifications travel beside these, in `NotificationSummary.notifications`
 * (src/lib/notifications.ts), since they are counted and read differently
 * (unread until opened, not by due time).
 */
export interface NotificationItem {
  kind: "task";
  /** The task's id. */
  id: string;
  title: string;
  /** When it is due (ISO instant). */
  at: string;
  leadId: string;
  /** The organization's name. */
  leadName: string;
  /** The viewer may open the lead now: they can see it and it isn't in Trash. */
  canOpen: boolean;
  /** Given to the viewer by someone else since they last looked at the bell. */
  isNew: boolean;
  /** Who gave it to them (for "Assigned to you"); null when unknown. */
  fromName: string | null;
  /** When it was given to them (ISO). */
  assignedAt: string;
  /** Unit 3.7a-2: a step of a follow-up track (the row is marked "Follow-up"). */
  followUp?: boolean;
  /**
   * Unit 3.7a-2 (done rule follow-up.md 7): an email step on a lead the
   * viewer may email now; the row offers "Write email" (unit 3.26), which opens
   * the compose panel for this step. Null otherwise.
   */
  /** Run 3: `toEmail` is "" when the lead has no working email (the row's button is then Add email). */
  emailStep?: {
    toName: string | null;
    toEmail: string;
    aiDraftReady?: boolean;
    publishedEmailCandidate?: string | null;
    invite?: boolean;
    meetingAt?: string | null;
  } | null;
  /**
   * Unit 3.26 (done rules sales-small-fixes.md 1 and 4): what the row needs to
   * act like Today's. `callStep`: a follow-up step that is only a call (it
   * offers "No answer" and "They answered" instead of Complete). `canEdit`:
   * the viewer may log an outcome on the lead (it is theirs or unassigned, or
   * they are an admin, and it isn't in Trash). `leadStatus`, `phone` and
   * `outreachBlock` are sent only when `canEdit`; Call is hidden without a
   * phone or with a block (do not call, or paused by a Review item).
   */
  callStep?: boolean;
  /** Run 3 (R05): a step done only by sending (an email step, the meeting's invite): the row has no Complete. */
  sendStep?: boolean;
  canEdit?: boolean;
  leadStatus?: LeadStatus | null;
  phone?: string | null;
  outreachBlock?: OutreachBlock | null;
  /**
   * Unit 5.5a (done rule cadences.md 2): a follow-up step paused because the
   * lead replied, and who replied; the row says "Paused: <name> replied" and
   * isn't due or counted. Null (or absent) for every other row.
   */
  pausedBy?: string | null;
}

/** The bell's numbers, as the server counted them. */
export interface NotificationCounts {
  /** Open, past due, not new. */
  overdue: number;
  /** Open, due later today (Eastern day), not new. */
  dueToday: number;
  /** Open and new (given by someone else since the viewer last looked), whenever due. */
  assigned: number;
  /** The badge: every task above once. */
  total: number;
}

/** What the bell shows for one person (sent over the live stream and by GET /api/tasks/summary). */
export interface NotificationSummary {
  /** When the server counted (ISO); the browser keeps the newest. */
  at: string;
  /** The US Eastern day the server counted for (YYYY-MM-DD). */
  day: string;
  counts: NotificationCounts;
  /** The rows, new ones first, then by due time; at most `NOTIFICATION_ITEM_LIMIT`. */
  items: NotificationItem[];
  /**
   * Unit 3.2a (done rules notifications.md 1 to 3): the person's own
   * notifications (a lead given to them, a Review item on a lead of theirs),
   * newest first, with the exact number unread.
   */
  notifications: LeadNotifications;
}

/**
 * The badge (done rule notifications.md 2): unread notifications plus the
 * task counts the bell already shows (3.1b: overdue, due today, new).
 */
export function badgeCount(summary: Pick<NotificationSummary, "counts" | "notifications"> | null | undefined): number | null {
  if (!summary) return null;
  return summary.counts.total + (summary.notifications?.unread ?? 0);
}

/** At most this many rows travel with the summary; the counts are always exact. */
export const NOTIFICATION_ITEM_LIMIT = 100;

/** The badge's text: the number, or "99+". */
export function badgeText(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** Whether `next` was counted after `current` (so it should replace it). */
export function isNewerSummary(next: NotificationSummary, current: NotificationSummary | null): boolean {
  return !current || next.at >= current.at;
}

export interface NotificationBuckets {
  assigned: NotificationItem[];
  overdue: NotificationItem[];
  dueToday: NotificationItem[];
  /** Unit 5.5a: follow-up steps paused after a reply (not due). */
  paused: NotificationItem[];
}

/**
 * The panel's three lists, as of `now`: "Assigned to you" (new ones, and
 * those in `keepAssigned`, the ones that were new when the panel opened and
 * stay there while it is open), then overdue, then due today. A task is in
 * one list only. Anything else (a stale row from before Eastern midnight that
 * is neither overdue nor due today) is left out.
 */
export function bucketNotifications(
  items: NotificationItem[],
  now: Date,
  keepAssigned: ReadonlySet<string> = new Set(),
): NotificationBuckets {
  const buckets: NotificationBuckets = { assigned: [], overdue: [], dueToday: [], paused: [] };
  for (const item of items) {
    const task = { status: "open" as const, dueAt: item.at };
    if (item.pausedBy) buckets.paused.push(item);
    else if (item.isNew || keepAssigned.has(item.id)) buckets.assigned.push(item);
    else if (isTaskOverdue(task, now)) buckets.overdue.push(item);
    else if (isTaskDueToday(task, now)) buckets.dueToday.push(item);
  }
  const byDue = (a: NotificationItem, b: NotificationItem) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
  buckets.assigned.sort(byDue);
  buckets.overdue.sort(byDue);
  buckets.dueToday.sort(byDue);
  buckets.paused.sort(byDue);
  return buckets;
}

/**
 * @deprecated Unit 3.15: "due today" is the Eastern day now; use
 * `nextEasternMidnight` from src/lib/time.ts. Kept only so the tests now out
 * of date still compile; it answers Eastern midnight.
 */
export const nextKarachiMidnight = nextEasternMidnight;

/** How long a task has been overdue, short: "5 min", "2 h", "3 days". */
export function overdueFor(dueAt: string | Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - new Date(dueAt).getTime()) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

// --- Today ------------------------------------------------------------------------

/** What a Today task row needs of its lead. */
export type TodayTaskLead = Pick<
  LeadSummary,
  | "id"
  | "organizationId"
  | "organizationName"
  | "personName"
  | "phone"
  | "workingEmail"
  | "emailAllowed"
  | "doNotEmail"
  | "doNotCall"
  | "outreachBlock"
  | "mailingAddress"
  | "assignedRepId"
> &
  Partial<Pick<LeadSummary, "publishedEmailCandidate" | "agreedTime" | "status" | "version">> & {
  /** The lead or its organization is in Trash: shown, marked, no call or email (rule 4). */
  inTrash: boolean;
  /** The viewer may open it (sees it, not in Trash). A task's owner keeps it on a lead since given to another rep. */
  canOpen: boolean;
};

export interface TodayTask {
  task: TaskView;
  lead: TodayTaskLead;
}

export interface TodayTasks {
  /** "mine": the viewer's own open tasks; "everyone": every open task (admins only). */
  scope: "mine" | "everyone";
  /** The server's "now" when it rendered (ISO), used until the browser's clock is known. */
  now: string;
  tasks: TodayTask[];
  /** More open tasks due after today exist than were loaded (`TODAY_TASK_LIMIT`). */
  truncated: boolean;
  /**
   * Phase 8: more open tasks are due by the end of today than were loaded
   * (`TODAY_DUE_TASK_LIMIT`, far above any real day); the page says so beside the overdue count.
   */
  dueTruncated?: boolean;
  /** The viewer is an admin, so "Everyone's tasks" is offered. */
  canSeeEveryone: boolean;
  /**
   * Unit 3.2b (done rule notifications.md 9(b)): everyone's tasks filtered to
   * one person (`?tasks=everyone&owner=<id>`, admins only; the admin digest
   * opens it); null when not filtered.
   */
  owner?: { id: string; name: string } | null;
}

/** At most this many open tasks due after today load on Today. */
export const TODAY_TASK_LIMIT = 300;

/**
 * Phase 8: at most this many open tasks due by the end of today (overdue or
 * not) load on Today, apart from the later ones, so the overdue count and its
 * rows are never cut short by `TODAY_TASK_LIMIT`.
 */
export const TODAY_DUE_TASK_LIMIT = 2000;

/** Days after today whose tasks show on Today without "Show all". */
export const TODAY_LATER_DAYS = 7;

export interface TaskGroups<T> {
  /** Unit 5.5a: follow-up steps paused after the lead replied (not due, not overdue). */
  paused: T[];
  overdue: T[];
  today: T[];
  /** Due after today, up to `TODAY_LATER_DAYS` days ahead. */
  later: T[];
  /** Due after that, behind "Show all". */
  beyond: T[];
}

/**
 * Open tasks for Today, as of `now`: overdue first (the longest overdue on
 * top), then due today (US Eastern day), then the next seven days, then the
 * rest. Each list soonest first.
 */
export function groupOpenTasks<T extends { task: Pick<TaskView, "status" | "dueAt" | "createdAt" | "id" | "paused"> }>(
  items: T[],
  now: Date,
  laterDays = TODAY_LATER_DAYS,
): TaskGroups<T> {
  const groups: TaskGroups<T> = { paused: [], overdue: [], today: [], later: [], beyond: [] };
  const horizon = easternInstant(addDays(easternDate(now), laterDays + 1)).getTime();
  const sorted = [...items].sort(
    (a, b) =>
      new Date(a.task.dueAt).getTime() - new Date(b.task.dueAt).getTime() ||
      new Date(a.task.createdAt).getTime() - new Date(b.task.createdAt).getTime() ||
      a.task.id.localeCompare(b.task.id),
  );
  for (const item of sorted) {
    if (item.task.status !== "open") continue;
    if (item.task.paused) groups.paused.push(item);
    else if (isTaskOverdue(item.task, now)) groups.overdue.push(item);
    else if (isTaskDueToday(item.task, now)) groups.today.push(item);
    else if (new Date(item.task.dueAt).getTime() < horizon) groups.later.push(item);
    else groups.beyond.push(item);
  }
  return groups;
}

/** Everyone's tasks (admins), by owner: the viewer first, then by name, "nobody" last. */
export function groupByOwner<T extends { task: Pick<TaskView, "ownerId" | "ownerName"> }>(
  items: T[],
  viewerId: string,
): { ownerId: string | null; ownerName: string | null; you: boolean; items: T[] }[] {
  const byOwner = new Map<string, { ownerId: string | null; ownerName: string | null; you: boolean; items: T[] }>();
  for (const item of items) {
    const key = item.task.ownerId ?? "";
    let group = byOwner.get(key);
    if (!group) {
      group = { ownerId: item.task.ownerId, ownerName: item.task.ownerName, you: item.task.ownerId === viewerId, items: [] };
      byOwner.set(key, group);
    }
    group.items.push(item);
  }
  return [...byOwner.values()].sort((a, b) => {
    if (a.you !== b.you) return a.you ? -1 : 1;
    if ((a.ownerId === null) !== (b.ownerId === null)) return a.ownerId === null ? 1 : -1;
    return (a.ownerName ?? "").localeCompare(b.ownerName ?? "");
  });
}
