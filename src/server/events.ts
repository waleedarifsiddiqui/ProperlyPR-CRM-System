import type { ChangeEntry, ClientEvent, LeadSummary } from "@/lib/lead-types";
import { canViewLead, type Viewer } from "./lead-access";

/**
 * Live updates (done rule 1, "status changes show on other screens without
 * refresh").
 *
 * Server functions that change a lead call `publishLeadChange()` after their
 * transaction commits. `GET /api/events` (src/app/api/events/route.ts) keeps a
 * server-sent-events stream open for each signed-in browser, subscribes here,
 * and forwards each event to that browser only if `eventForViewer()` says the
 * person may see the lead.
 *
 * Transport: `InProcessTransport` below by default (one Node.js process
 * delivers every event to every open stream: `next dev`, Vitest, the
 * Playwright server). With Postgres (`DATABASE_URL`), src/instrumentation.ts
 * installs `PostgresTransport` (src/server/events-postgres.ts, unit 1.10) at
 * start-up with `setEventTransport()`, so a change made on one server instance
 * reaches browsers streaming from another, over LISTEN/NOTIFY. Publishers and
 * subscribers don't change either way.
 */

/** A change to a lead, as published by the server functions. */
export interface LeadChangeEvent {
  type: "lead.changed";
  /** Unique per event; browsers ignore repeats. */
  id: string;
  lead: LeadSummary;
  change: ChangeEntry;
  /** The rep before the change, so a rep who just lost the lead is told to hide it. */
  previousAssignedRepId: string | null;
  /**
   * The lead was moved to Trash (unit 1.7). Everyone who could see it is told
   * to drop it (`lead.hidden` with `reason: "trashed"`); nobody gets the change
   * itself, since a deleted lead is on no list. Restoring it is an ordinary
   * `lead.changed`, which brings it back.
   */
  trashed?: boolean;
  /**
   * Unit 3.5 (comments.md rules 4 and 5): a comment was written, edited or
   * removed (change kind `comment`; the lead itself is unchanged). These
   * people may see the lead only through a mention (or could until this
   * change), and get the change too.
   */
  alsoVisibleTo?: string[];
}

/**
 * Something changed in user management (Settings → Users, unit 1.3): a sign-up
 * arrived, or an admin approved, added, disabled, removed or changed someone.
 * Admins receive the new number of people waiting for approval (the badge on
 * Settings and the notice on Today); the person who changed is told too, so
 * their open screens can re-check their access at once.
 */
export interface UsersChangedEvent {
  type: "users.changed";
  id: string;
  pendingCount: number;
  /** The account that changed, if one did. */
  subjectId: string | null;
}

/**
 * A CSV import committed (unit 1.4): organizations and leads were created or
 * filled in. Imports can touch thousands of leads, so instead of one
 * `lead.changed` per lead, every open screen gets this one event and re-runs
 * its server query (which applies the viewer's own visibility).
 */
export interface LeadsImportedEvent {
  type: "leads.imported";
  id: string;
  batchId: string;
  /**
   * Existing leads whose rep the import changed (it only ever assigns leads
   * nobody had). Someone who could see one before and can't now is told to
   * hide it, like `lead.hidden` for a single change, so a stale row doesn't
   * stay on their open table, board or slide-over (unit 1.5).
   */
  reassigned: ReassignedLead[];
}

export interface ReassignedLead {
  leadId: string;
  assignedRepId: string | null;
  previousAssignedRepId: string | null;
}

/**
 * JustCall told us something about a call that changed nothing on a lead
 * (unit 2.3): a call was stored, or its AI report arrived. Open Calls lists
 * and lead records re-read it. Carries ids only; whoever may see the call
 * (`eventForViewer`) is told which call, and which lead if they may see it.
 */
export interface CallChangedEvent {
  type: "call.changed";
  id: string;
  callId: string;
  /** The call's lead, null when it has none or it is in Trash. */
  leadId: string | null;
  /** That lead's rep (null: unassigned, or no lead). */
  leadAssignedRepId: string | null;
  /** The CRM user who made or took the call, if known. */
  agentUserId: string | null;
}

/**
 * A lead's Instantly conversation changed without a timeline entry (unit 2.9):
 * emails read from Instantly after a reply arrived, or after "Check
 * Instantly". Open records re-read the conversation, which applies the
 * viewer's own campaign rule. Carries ids only; whoever may see the lead is
 * told which lead.
 */
export interface ConversationChangedEvent {
  type: "conversation.changed";
  id: string;
  leadId: string;
  /** The lead's rep (null: unassigned). */
  leadAssignedRepId: string | null;
}

/**
 * Tasks on a lead changed (unit 3.1a): one was added, completed, edited,
 * reopened or deleted, or the lead became do not call and its open outreach
 * tasks were cancelled. Carries ids only: open records re-read the lead's
 * tasks (and timeline), and unit 3.1b's Today list and bell re-read the
 * viewer's own. Nothing on the lead itself changed, so there is no
 * `lead.changed` (tasks never bump the lead's `version`).
 */
export interface TaskChangedEvent {
  type: "task.changed";
  id: string;
  leadId: string;
  /** The lead's rep (null: unassigned). */
  leadAssignedRepId: string | null;
  /** The owners of the tasks that changed, before and after (a task given to someone else names both). */
  ownerIds: string[];
}

/**
 * A person looked at their notification bell (unit 3.1b): the new tasks it
 * showed are no longer new. Their own other screens (a phone and a desktop)
 * recount their bell; nobody else hears of it, and no browser receives the
 * event itself (`eventForViewer` drops it; the stream sends a new summary).
 */
export interface TasksSeenEvent {
  type: "tasks.seen";
  id: string;
  userId: string;
}

/**
 * Unit 3.2a (done rules notifications.md 1 and 3): these people's
 * notifications changed: they were given one (a lead assigned to them by
 * someone else, a Review item on a lead of theirs), or read one on some
 * screen. Ids only. Their own streams recount their bell and send the new
 * summary; nobody else hears of it, and no browser receives the event itself
 * (`eventForViewer` drops it).
 */
export interface NotificationChangedEvent {
  type: "notification.changed";
  id: string;
  /** Whose notifications changed (at most `MAX_NOTIFIED_USERS` per event; `publishNotificationsChanged` splits). */
  userIds: string[];
}

/** At most this many user ids in one `notification.changed` (37 bytes each in a NOTIFY envelope). */
export const MAX_NOTIFIED_USERS = 50;

/**
 * Unit 2.15 (docs/done/shared-sender.md rule 3): the shared mailbox
 * (hunza.k@properlypr.com) was connected, disconnected, or forgotten because
 * Google no longer accepts its permission. Everyone hears it: open compose
 * panels say at once whether anyone can send, and Settings shows the state.
 * Carries only whether it is connected now.
 */
export interface MailboxChangedEvent {
  type: "mailbox.changed";
  id: string;
  connected: boolean;
}

export type WorkspaceEvent =
  | LeadChangeEvent
  | UsersChangedEvent
  | LeadsImportedEvent
  | CallChangedEvent
  | ConversationChangedEvent
  | TaskChangedEvent
  | TasksSeenEvent
  | NotificationChangedEvent
  | MailboxChangedEvent;
export type EventListener = (event: WorkspaceEvent) => void;

/** The seam between publishers and the transport (see the module comment). */
export interface EventTransport {
  publish(event: WorkspaceEvent): void;
  subscribe(listener: EventListener): () => void;
}

/** Delivers events to listeners in this process. */
export class InProcessTransport implements EventTransport {
  private listeners = new Set<EventListener>();

  publish(event: WorkspaceEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        // One broken stream must not stop the others.
        console.error("Live updates: a listener failed", error);
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.listeners.size;
  }
}

// Kept on globalThis: route handlers and Server Actions can be compiled into
// separate module graphs (and hot reloads re-evaluate modules), but they must
// share one bus.
const globalForEvents = globalThis as typeof globalThis & {
  __properlyprEvents?: EventTransport;
};

function transport(): EventTransport {
  globalForEvents.__properlyprEvents ??= new InProcessTransport();
  return globalForEvents.__properlyprEvents;
}

/** Replaces the transport (multi-instance production, or tests). */
export function setEventTransport(next: EventTransport): void {
  globalForEvents.__properlyprEvents = next;
}

export function publishLeadChange(event: Omit<LeadChangeEvent, "type" | "id">): LeadChangeEvent {
  const full: LeadChangeEvent = { type: "lead.changed", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

export function publishUsersChanged(event: Omit<UsersChangedEvent, "type" | "id">): UsersChangedEvent {
  const full: UsersChangedEvent = { type: "users.changed", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

export function publishLeadsImported(event: Omit<LeadsImportedEvent, "type" | "id">): LeadsImportedEvent {
  const full: LeadsImportedEvent = { type: "leads.imported", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

export function publishCallChanged(event: Omit<CallChangedEvent, "type" | "id">): CallChangedEvent {
  const full: CallChangedEvent = { type: "call.changed", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

export function publishConversationChanged(event: Omit<ConversationChangedEvent, "type" | "id">): ConversationChangedEvent {
  const full: ConversationChangedEvent = { type: "conversation.changed", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

export function publishTaskChanged(event: Omit<TaskChangedEvent, "type" | "id">): TaskChangedEvent {
  const full: TaskChangedEvent = { type: "task.changed", id: crypto.randomUUID(), ...event, ownerIds: [...new Set(event.ownerIds)] };
  transport().publish(full);
  return full;
}

export function publishTasksSeen(event: Omit<TasksSeenEvent, "type" | "id">): TasksSeenEvent {
  const full: TasksSeenEvent = { type: "tasks.seen", id: crypto.randomUUID(), ...event };
  transport().publish(full);
  return full;
}

/**
 * Unit 3.2a: after the commit that gave these people notifications (or marked
 * theirs read), tell their streams. Duplicates and empty lists are dropped;
 * a long list goes out in events of at most `MAX_NOTIFIED_USERS`.
 */
export function publishNotificationsChanged(userIds: Iterable<string | null | undefined>): NotificationChangedEvent[] {
  const unique = [...new Set([...userIds].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const published: NotificationChangedEvent[] = [];
  for (let i = 0; i < unique.length; i += MAX_NOTIFIED_USERS) {
    const full: NotificationChangedEvent = { type: "notification.changed", id: crypto.randomUUID(), userIds: unique.slice(i, i + MAX_NOTIFIED_USERS) };
    transport().publish(full);
    published.push(full);
  }
  return published;
}

/** Unit 2.15: after the shared mailbox's row was saved or deleted (committed), tell every screen. */
export function publishMailboxChanged(event: Omit<MailboxChangedEvent, "type" | "id">): MailboxChangedEvent {
  const full: MailboxChangedEvent = { type: "mailbox.changed", id: crypto.randomUUID(), connected: event.connected };
  transport().publish(full);
  return full;
}

export function subscribeToEvents(listener: EventListener): () => void {
  return transport().subscribe(listener);
}

/**
 * Unit 3.1b: whether an event may change this person's notification bell, so
 * their live stream counts it again (`loadNotificationSummary`) and sends the
 * new summary.
 *
 * - `task.changed` naming them among the owners: one of their tasks was
 *   added, given to or taken from them, edited, completed, reopened, deleted,
 *   or cancelled because its lead became do not call;
 * - `tasks.seen` for them: they looked at the bell on another screen;
 * - a lead change or an import touching a lead their bell lists
 *   (`bellLeadIds`): it may have gone to Trash, to another rep or been
 *   renamed, which the panel's row shows;
 * - any import: it may have marked leads do not call (it publishes
 *   `task.changed` for those too; this is a cheap second chance);
 * - unit 3.2a: `notification.changed` naming them (they were given a
 *   notification, or read one on another screen). Notifications' leads are in
 *   `bellLeadIds` too, so a lead they name going to Trash or another rep
 *   recounts (rule 2's "says so instead of opening").
 */
export function touchesTaskSummary(event: WorkspaceEvent, viewerId: string, bellLeadIds: ReadonlySet<string>): boolean {
  switch (event.type) {
    case "task.changed":
      return event.ownerIds.includes(viewerId);
    case "tasks.seen":
      return event.userId === viewerId;
    case "notification.changed":
      return event.userIds.includes(viewerId);
    case "lead.changed":
      return bellLeadIds.has(event.lead.id);
    case "leads.imported":
      return true;
    default:
      return false;
  }
}

/**
 * What one person's browser receives for an event.
 *
 * Lead changes: the change if they may see the lead now; "hide it" if they
 * could see it before the change but not after (it was reassigned away from
 * them); nothing otherwise.
 *
 * User changes: admins get the pending count; the person whose account
 * changed gets `you: true` (and no count unless they are an admin); nobody
 * else hears about it.
 *
 * Imports: everyone is told to refresh; the event carries no lead data, and
 * the refreshed lists only show what each person may see. It does carry the
 * ids of leads the import took away from this person (they could see them
 * before, not after), so their screens drop those at once (`hiddenLeadIds`).
 *
 * Calls (unit 2.3): the Calls list's rule. Admins; the rep who made or took
 * the call; anyone who may see its lead. The lead id is sent only to those
 * who may see the lead.
 *
 * Conversations (unit 2.9): anyone who may see the lead, with its id only.
 *
 * Tasks (unit 3.1a): anyone who may see the lead, and the tasks' owners
 * (`mine: true`), with the lead's id only.
 *
 * The shared mailbox (unit 2.15): everyone, as it is (whether it is connected).
 */
export function eventForViewer(event: WorkspaceEvent, viewer: Viewer): ClientEvent | null {
  if (event.type === "mailbox.changed") return { type: "mailbox.changed", id: event.id, connected: event.connected };
  // Unit 3.1b: only the stream acts on it (touchesTaskSummary); browsers get the new summary instead.
  if (event.type === "tasks.seen") return null;
  // Unit 3.2a: the same: the person's stream recounts their bell and sends the summary, nothing else.
  if (event.type === "notification.changed") return null;
  if (event.type === "task.changed") {
    const mine = event.ownerIds.includes(viewer.id);
    if (!mine && !canViewLead(viewer, event.leadAssignedRepId)) return null;
    return { type: "task.changed", id: event.id, leadId: event.leadId, mine };
  }
  if (event.type === "conversation.changed") {
    // Unit 2.9: those who may see the lead; the conversation they re-read is filtered by campaign.
    if (!canViewLead(viewer, event.leadAssignedRepId)) return null;
    return { type: "conversation.changed", id: event.id, leadId: event.leadId };
  }
  if (event.type === "call.changed") {
    const seesLead = event.leadId !== null && canViewLead(viewer, event.leadAssignedRepId);
    const agent = event.agentUserId !== null && event.agentUserId === viewer.id;
    if (viewer.role !== "admin" && !seesLead && !agent) return null;
    return { type: "call.changed", id: event.id, callId: event.callId, leadId: seesLead ? event.leadId : null };
  }
  if (event.type === "leads.imported") {
    const hiddenLeadIds = event.reassigned
      .filter((r) => canViewLead(viewer, r.previousAssignedRepId) && !canViewLead(viewer, r.assignedRepId))
      .map((r) => r.leadId);
    return { type: "leads.imported", id: event.id, batchId: event.batchId, hiddenLeadIds };
  }
  if (event.type === "users.changed") {
    const you = event.subjectId === viewer.id;
    const admin = viewer.role === "admin";
    if (!admin && !you) return null;
    return {
      type: "users.changed",
      id: event.id,
      pendingCount: admin ? event.pendingCount : null,
      subjectId: admin ? event.subjectId : null,
      you,
    };
  }
  if (event.trashed) {
    // Moved to Trash: whoever could see it drops it; the rep is unchanged by
    // trashing, but check the one before too in case.
    if (canViewLead(viewer, event.lead.assignedRepId) || canViewLead(viewer, event.previousAssignedRepId)) {
      return { type: "lead.hidden", id: event.id, leadId: event.lead.id, reason: "trashed" };
    }
    return null;
  }
  // Unit 3.5: a comment also reaches the people a mention lets see the lead (only comment changes carry them).
  if (canViewLead(viewer, event.lead.assignedRepId) || (event.change.kind === "comment" && event.alsoVisibleTo?.includes(viewer.id))) {
    return { type: "lead.changed", id: event.id, lead: event.lead, change: event.change };
  }
  if (canViewLead(viewer, event.previousAssignedRepId)) {
    return { type: "lead.hidden", id: event.id, leadId: event.lead.id };
  }
  return null;
}

/** One server-sent-events message. */
export function formatSse(event: ClientEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}
