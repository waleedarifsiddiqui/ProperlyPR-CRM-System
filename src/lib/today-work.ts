import type { LeadSummary } from "./lead-types";
import { describeDueAt, type ObligationBlocker } from "./obligation";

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
 * Run 2: each row is now the lead's current obligation (src/server/obligation.ts,
 * the "one source for what is next" rule), the same one every list shows.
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
  /**
   * Run 2 (R02): the meeting this row's deadline is for (an invite due today
   * for a meeting tomorrow), shown apart from the deadline; null otherwise.
   */
  appointmentAt: string | null;
  /** Run 2: the deadline is a meeting invitation's ("Invite due"), not an appointment. */
  invite: boolean;
  /** Run 2 (R01): the email can't be sent yet (no working email, or do not email); the row offers the repair. */
  blocker: ObligationBlocker | null;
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
  /**
   * Phase 8: a section's query hit its row limit (600), so some work may not be listed or counted; the header
   * says so beside the counts. Optional for callers that build a TodayWork by hand (tests).
   */
  truncated?: boolean;
  sections: Record<TodaySection, TodayWorkRow[]>;
  /** Each section's count for its heading (First calls: every eligible lead, even past the rows shown). */
  counts: Record<TodaySection, number>;
  /** Everything past its time: missed agreed times, and emails and calls past due (today-sections.md 2). */
  overdue: number;
  /** Run 2 (R02-C): the agreed times in the header, callbacks and meetings counted apart. */
  agreed: { callbacks: number; meetings: number };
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
): Pick<TodayWork, "sections" | "counts" | "overdue" | "agreed"> {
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
  // R02-C: a meeting is never counted as a call; each agreed time counts once.
  const agreedRows = [...sections.missed, ...sections.upcoming];
  const agreed = {
    callbacks: agreedRows.filter((r) => r.kind === "callback").length,
    meetings: agreedRows.filter((r) => r.kind === "meeting").length,
  };
  return { sections, counts, overdue, agreed };
}

/** The rows in the order the page shows them (section by section), for focus and Previous / Next. */
export function todayRowsInOrder(work: Pick<TodayWork, "sections">): TodayWorkRow[] {
  return TODAY_SECTIONS.flatMap((s) => work.sections[s]);
}

/**
 * When a row is due, in Eastern, and how late it is: the shared rule's words
 * (`describeDueAt`, src/lib/obligation.ts), so Today, the lists and the panel
 * say "2:31 PM ET · 58 minutes late" the same way (R02-A).
 */
export const describeTodayDue = describeDueAt;
