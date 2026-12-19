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
 * Transport: in-process. One Node.js process (`next dev`, or one `next start`)
 * delivers every event to every open stream. Production with several
 * instances needs a shared channel so that a change made on instance A
 * reaches browsers connected to instance B: implement `EventTransport` on
 * Postgres LISTEN/NOTIFY (one `LISTEN lead_events` connection per instance,
 * `NOTIFY lead_events, '<json>'` in `publish`, payloads under 8000 bytes, so
 * send the lead id and re-read the summary) or on Redis pub/sub, and install
 * it once at start-up with `setEventTransport()`. Nothing else changes.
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

export type WorkspaceEvent = LeadChangeEvent | UsersChangedEvent | LeadsImportedEvent;
export type EventListener = (event: WorkspaceEvent) => void;

/** The seam for a multi-instance transport (see the module comment). */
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

export function subscribeToEvents(listener: EventListener): () => void {
  return transport().subscribe(listener);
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
 */
export function eventForViewer(event: WorkspaceEvent, viewer: Viewer): ClientEvent | null {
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
  if (canViewLead(viewer, event.lead.assignedRepId)) {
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
