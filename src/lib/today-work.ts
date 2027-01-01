import type { LeadSummary } from "./lead-types";
import { easternDate, formatEasternTime, formatShortDate } from "./time";

/**
 * Run 4, R09 (done rules second-walkthrough-runs.md R09, today-sections.md 2):
 * Today as the signed-in rep's own work, in this order: missed agreed times,
 * upcoming agreed times, emails to send, follow-up calls, first calls. Each
 * row is one thing owed on one lead, read from the follow-up engine's steps
 * and the tasks people add, the meetings agreed on leads (Meeting booked with
 * its time) and the leads nobody has called yet; never from the imported due
 * date. The server (src/server/today-work.ts, `todayWork`) loads the items;
 * this file sorts them into sections, so the page, the sidebar's overdue
 * count and the unit tests agree. Pure and safe in the browser.
 *
 * Run 2 will grow `todayWork` into the shared obligation function (the "one
 * source for what is next" rule); these sections are its first reader.
 */

export const TODAY_SECTIONS = ["missed", "upcoming", "emails", "calls", "first_calls"] as const;
export type TodaySection = (typeof TODAY_SECTIONS)[number];

export const TODAY_SECTION_LABELS: Record<TodaySection, string> = {
  missed: "Missed agreed times",
  upcoming: "Upcoming agreed times",
  emails: "Emails to send",
  calls: "Follow-up calls",
  first_calls: "First calls",
};

/** What is owed: a callback at an agreed time, a meeting, an email, a call, or a first call. */
export type TodayWorkKind = "callback" | "meeting" | "email" | "call" | "first_call";

/** One thing owed on one lead, as the server loaded it (before sorting into sections). */
export interface TodayWorkItem {
  kind: TodayWorkKind;
  /** The task (a follow-up step or a task someone added); null for a meeting or a first call. */
  taskId: string | null;
  /** What is owed, in words ("Callback requested: Call at the agreed time", "Meeting at the agreed time"). */
  owed: string;
  /** When it is due (ISO instant); null for a first call, which has no due time. */
  dueAt: string | null;
  /** A step of a follow-up track (the row is marked "Follow-up"). */
  followUp: boolean;
  /**
   * A follow-up step that sends an email: the row's "Write email" opens it (its AI draft, or its template).
   * Unit 3.26: `aiDraftReady` puts the "AI draft ready" chip beside it.
   */
  emailStep: { taskId: string; title: string; aiDraftReady?: boolean } | null;
  /** Whose work it is: the task's owner, or the lead's rep. */
  ownerId: string | null;
  ownerName: string | null;
  lead: LeadSummary;
}

export interface TodayWorkRow extends TodayWorkItem {
  /** Unique in the page: the task, the meeting's lead or the first call's lead. */
  key: string;
  section: TodaySection;
  /** Past its time (strictly before now). */
  overdue: boolean;
}

export interface TodayWork {
  /** When the server built it (ISO); the page renders with it until the browser's clock takes over. */
  now: string;
  /** The Eastern sales day (YYYY-MM-DD). */
  today: string;
  scope: "mine" | "everyone";
  /** Admins only: the Everyone view of the same list. */
  canSeeEveryone: boolean;
  /** An admin's Everyone view filtered to one person (the admin digest opens it), else null. */
  owner: { id: string; name: string } | null;
  sections: Record<TodaySection, TodayWorkRow[]>;
  /** Each section's count for its heading (First calls: every eligible lead, even past the rows shown). */
  counts: Record<TodaySection, number>;
  /** Everything past its time: missed agreed times, and emails and calls past due (today-sections.md 2). */
  overdue: number;
}

/** First calls listed at most (the heading counts them all). */
export const FIRST_CALLS_SHOWN = 50;

function keyOf(item: TodayWorkItem): string {
  if (item.taskId) return `task:${item.taskId}`;
  return `${item.kind}:${item.lead.id}`;
}

/** The section an item belongs to at `now`. */
export function sectionOf(item: TodayWorkItem, now: Date): TodaySection {
  switch (item.kind) {
    case "callback":
    case "meeting":
      return item.dueAt !== null && new Date(item.dueAt).getTime() < now.getTime() ? "missed" : "upcoming";
    case "email":
      return "emails";
    case "call":
      return "calls";
    case "first_call":
      return "first_calls";
  }
}

const byDue = (a: TodayWorkRow, b: TodayWorkRow) =>
  (a.dueAt ?? "").localeCompare(b.dueAt ?? "") || a.lead.organizationName.localeCompare(b.lead.organizationName) || a.key.localeCompare(b.key);

/**
 * Sorts the items into Today's sections, each soonest first (the oldest
 * missed time first); first calls keep the order the server gave (oldest
 * lead first). `firstCallsTotal` is every eligible first call, for the count.
 */
export function arrangeTodayWork(
  items: readonly TodayWorkItem[],
  now: Date,
  { firstCallsTotal }: { firstCallsTotal?: number } = {},
): Pick<TodayWork, "sections" | "counts" | "overdue"> {
  const sections: Record<TodaySection, TodayWorkRow[]> = { missed: [], upcoming: [], emails: [], calls: [], first_calls: [] };
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const section = sectionOf(item, now);
    const overdue = item.dueAt !== null && new Date(item.dueAt).getTime() < now.getTime();
    sections[section].push({ ...item, key, section, overdue });
  }
  for (const section of ["missed", "upcoming", "emails", "calls"] as const) sections[section].sort(byDue);
  const counts: Record<TodaySection, number> = {
    missed: sections.missed.length,
    upcoming: sections.upcoming.length,
    emails: sections.emails.length,
    calls: sections.calls.length,
    first_calls: Math.max(firstCallsTotal ?? 0, sections.first_calls.length),
  };
  const overdue = sections.missed.length + sections.emails.filter((r) => r.overdue).length + sections.calls.filter((r) => r.overdue).length;
  return { sections, counts, overdue };
}

/** The rows in the order the page shows them (section by section), for focus and Previous / Next. */
export function todayRowsInOrder(work: Pick<TodayWork, "sections">): TodayWorkRow[] {
  return TODAY_SECTIONS.flatMap((s) => work.sections[s]);
}

/**
 * When a row is due, in Eastern: "2:30 PM ET" today, "Dec 30, 2:30 PM ET"
 * on another day; and how late it is ("58 min late", "2 h late", "3 days late").
 */
export function describeTodayDue(dueAt: string, now: Date): { at: string; late: string | null } {
  const due = new Date(dueAt);
  const sameDay = easternDate(due) === easternDate(now);
  const at = `${sameDay ? "" : `${formatShortDate(easternDate(due))}, `}${formatEasternTime(due)} ET`;
  const minutes = Math.floor((now.getTime() - due.getTime()) / 60_000);
  if (due.getTime() >= now.getTime()) return { at, late: null };
  if (minutes < 60) return { at, late: `${Math.max(1, minutes)} min late` };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { at, late: `${hours} h late` };
  const days = Math.floor(hours / 24);
  return { at, late: `${days} ${days === 1 ? "day" : "days"} late` };
}
