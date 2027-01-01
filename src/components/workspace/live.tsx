"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { ClientEvent, LeadSummary } from "@/lib/lead-types";
import { isNewerSummary, type NotificationSummary } from "@/lib/task-summary";
import { easternDate, nextEasternMidnight } from "@/lib/time";

/**
 * Live updates in the browser (done rule 1).
 *
 * One EventSource per tab listens to GET /api/events. Each "lead.changed"
 * event carries the lead as it now is; the store below keeps the newest copy
 * of every changed lead (by `version`), and the hooks overlay those copies on
 * whatever the server rendered, so the board, the table, Today and the
 * slide-over update in place without a reload. A short while after a burst of
 * remote events the page's server components are refreshed too
 * (router.refresh), which settles sorting, paging and counts.
 *
 * Changes made in this tab are applied from the Server Action's reply
 * (`applyLocal`) and are not flashed when their own event comes back.
 */

export type ConnectionState = "connecting" | "live" | "offline";

/** How many recent event ids each tab remembers to ignore repeats. */
const SEEN_LIMIT = 500;

type ChangeListener = (event: Extract<ClientEvent, { type: "lead.changed" }>) => void;
type UsersListener = (event: Extract<ClientEvent, { type: "users.changed" }>) => void;
type CallListener = (event: Extract<ClientEvent, { type: "call.changed" }>) => void;
type ConversationListener = (event: Extract<ClientEvent, { type: "conversation.changed" }>) => void;
type TaskListener = (event: Extract<ClientEvent, { type: "task.changed" }>) => void;
type MailboxListener = (event: Extract<ClientEvent, { type: "mailbox.changed" }>) => void;

export class LeadStore {
  private patches = new Map<string, LeadSummary>();
  private hidden = new Set<string>();
  /** Of `hidden`, the leads that were moved to Trash (unit 1.7), not given to another rep. */
  private trashed = new Set<string>();
  /**
   * Organization records this tab showed as "no longer yours" (their lead was
   * reassigned away). The page's refresh then can't load them, and the record
   * keeps saying why instead of "not found".
   */
  private lostOrganizations = new Set<string>();
  /** Lead id → id of the remote event that last changed it (drives the flash). */
  private flashes = new Map<string, string>();
  private localVersions = new Map<string, number>();
  private pending = new Map<string, number>();
  private seen = new Set<string>();
  private listeners = new Set<() => void>();
  private changeListeners = new Set<ChangeListener>();
  private userListeners = new Set<UsersListener>();
  private callListeners = new Set<CallListener>();
  private conversationListeners = new Set<ConversationListener>();
  private taskListeners = new Set<TaskListener>();
  private mailboxListeners = new Set<MailboxListener>();
  connection: ConnectionState = "connecting";
  lastRemoteAt: number | null = null;
  /** People waiting for approval (admins only; null when unknown or not an admin). */
  pendingUsers: number | null = null;
  /** This person's notification bell (unit 3.1b); null until the stream has sent it. */
  taskSummary: NotificationSummary | null = null;
  private snapshot = 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;

  private notify() {
    this.snapshot++;
    for (const listener of [...this.listeners]) listener();
  }

  onUsersChange(listener: UsersListener) {
    this.userListeners.add(listener);
    return () => {
      this.userListeners.delete(listener);
    };
  }

  onChange(listener: ChangeListener) {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onCallChange(listener: CallListener) {
    this.callListeners.add(listener);
    return () => {
      this.callListeners.delete(listener);
    };
  }

  onConversationChange(listener: ConversationListener) {
    this.conversationListeners.add(listener);
    return () => {
      this.conversationListeners.delete(listener);
    };
  }

  onTaskChange(listener: TaskListener) {
    this.taskListeners.add(listener);
    return () => {
      this.taskListeners.delete(listener);
    };
  }

  onMailboxChange(listener: MailboxListener) {
    this.mailboxListeners.add(listener);
    return () => {
      this.mailboxListeners.delete(listener);
    };
  }

  private put(lead: LeadSummary): boolean {
    const current = this.patches.get(lead.id);
    if (current && current.version >= lead.version) return false;
    this.patches.set(lead.id, lead);
    this.hidden.delete(lead.id);
    this.trashed.delete(lead.id);
    return true;
  }

  /** This person may no longer see the lead (reassigned to another rep, or moved to Trash). */
  private hide(leadId: string, trashed = false) {
    this.hidden.add(leadId);
    this.patches.delete(leadId);
    if (trashed) this.trashed.add(leadId);
    else this.trashed.delete(leadId);
  }

  /**
   * This tab moved leads to Trash: drop them now, without waiting for the
   * event (which says the same thing a moment later).
   */
  trashLocal(leadIds: string[]) {
    for (const id of leadIds) this.hide(id, true);
    this.notify();
  }

  /**
   * This tab is about to change a lead. Its own event can arrive before the
   * Server Action replies; for a few seconds, events for the lead count as ours.
   */
  beginLocal(leadId: string) {
    this.pending.set(leadId, Date.now() + 8000);
  }

  /** A change this tab made, from the Server Action's reply. */
  applyLocal(lead: LeadSummary) {
    this.localVersions.set(lead.id, lead.version);
    this.pending.delete(lead.id);
    if (this.put(lead)) this.notify();
  }

  /** Returns true when the event was new to this tab. */
  receive(event: ClientEvent): boolean {
    if (this.seen.has(event.id)) return false;
    this.seen.add(event.id);
    // Repeats only arrive shortly after the original (a reconnect replay), so
    // remembering the latest few hundred ids is enough; drop the oldest.
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    if (event.type === "tasks.summary") {
      // The bell (unit 3.1b): the server's count for this person. Nothing to
      // refresh: the task.changed event that caused it has done that.
      this.setTaskSummary(event.summary);
      return false;
    }
    if (event.type === "users.changed") {
      this.pendingUsers = event.pendingCount;
      this.notify();
      if (!event.snapshot) for (const listener of [...this.userListeners]) listener(event);
      // The count sent when the stream opens is not a change.
      return !event.snapshot;
    }
    if (event.type === "leads.imported") {
      // A CSV import: nothing to patch; the caller refreshes the page's
      // server query, which brings in the new leads. Leads it gave to another
      // rep leave this person's screens at once, as with "lead.hidden".
      for (const leadId of event.hiddenLeadIds ?? []) this.hide(leadId);
      this.lastRemoteAt = Date.now();
      this.notify();
      return true;
    }
    if (event.type === "lead.hidden") {
      this.hide(event.leadId, event.reason === "trashed");
      this.notify();
      return true;
    }
    if (event.type === "call.changed") {
      // A call or its AI report (unit 2.3): no lead to patch. The caller
      // refreshes the page's server data (Calls list, the record's Calls
      // panel); the slide-over's panel re-reads it through onCallChange.
      this.lastRemoteAt = Date.now();
      this.notify();
      for (const listener of [...this.callListeners]) listener(event);
      return true;
    }
    if (event.type === "conversation.changed") {
      // A lead's Instantly conversation (unit 2.9): nothing to patch and no page
      // refresh; the record's conversation panel re-reads it.
      for (const listener of [...this.conversationListeners]) listener(event);
      return false;
    }
    if (event.type === "mailbox.changed") {
      // The shared mailbox (unit 2.15): no lead to patch and no page refresh;
      // the compose panel and Settings' card listen through onMailboxChange.
      for (const listener of [...this.mailboxListeners]) listener(event);
      return false;
    }
    if (event.type === "task.changed") {
      // Tasks on a lead (unit 3.1a): nothing to patch (the lead's version
      // doesn't change). The slide-over re-reads the lead through
      // onTaskChange; the page's server data (the organization record's
      // tasks and timeline) refreshes like after any remote change.
      this.lastRemoteAt = Date.now();
      this.notify();
      for (const listener of [...this.taskListeners]) listener(event);
      return true;
    }
    if (event.change.kind === "comment") {
      // Unit 3.5 (comments.md rules 5 and 6): a comment written, edited or removed. The lead itself didn't
      // change, so nothing is patched (a mentioned rep's lists never gain it); open records re-read it.
      this.lastRemoteAt = Date.now();
      this.notify();
      for (const listener of [...this.changeListeners]) listener(event);
      return true;
    }
    const fromHere =
      (this.localVersions.get(event.lead.id) ?? 0) >= event.lead.version ||
      (this.pending.get(event.lead.id) ?? 0) > Date.now();
    this.put(event.lead);
    if (!fromHere) {
      this.flashes.set(event.lead.id, event.id);
      this.lastRemoteAt = Date.now();
    }
    this.notify();
    for (const listener of [...this.changeListeners]) listener(event);
    return !fromHere;
  }

  /**
   * A bell summary from the stream, the summary route (Eastern midnight) or
   * the "seen" action. The newest count wins, so a slow reply can't put an
   * old number back.
   */
  setTaskSummary(summary: NotificationSummary) {
    if (!isNewerSummary(summary, this.taskSummary)) return;
    this.taskSummary = summary;
    this.notify();
  }

  setConnection(state: ConnectionState) {
    if (this.connection === state) return;
    this.connection = state;
    this.notify();
  }

  latest(lead: LeadSummary): LeadSummary {
    const patch = this.patches.get(lead.id);
    return patch && patch.version > lead.version ? patch : lead;
  }
  isHidden(id: string) {
    return this.hidden.has(id);
  }
  isTrashed(id: string) {
    return this.trashed.has(id);
  }
  /** Not a notify(): only read when the record's page is next rendered. */
  setOrganizationLost(organizationId: string, lost: boolean) {
    if (lost) this.lostOrganizations.add(organizationId);
    else this.lostOrganizations.delete(organizationId);
  }
  isOrganizationLost(organizationId: string) {
    return this.lostOrganizations.has(organizationId);
  }
  flashKey(id: string) {
    return this.flashes.get(id);
  }
  /** Changed leads this tab knows about that the server list may not include yet. */
  patched(): LeadSummary[] {
    return [...this.patches.values()];
  }
}

interface LiveContextValue {
  store: LeadStore;
}

const LiveContext = createContext<LiveContextValue | null>(null);

function useStore(): LeadStore {
  const value = useContext(LiveContext);
  if (!value) throw new Error("Live hooks need <LiveProvider>.");
  return value.store;
}

/**
 * Makes `store` the live store for the hooks below, without the stream.
 * LiveProvider uses it; tests use it to render against a store they filled.
 */
export function LeadStoreProvider({ store, children }: { store: LeadStore; children: React.ReactNode }) {
  const value = useMemo(() => ({ store }), [store]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

const REFRESH_AFTER_MS = 700;

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const store = useMemo(() => new LeadStore(), []);
  const router = useRouter();
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let stopped = false;

    const scheduleRefresh = () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => router.refresh(), REFRESH_AFTER_MS);
    };

    /**
     * An admin changed this person's own account: ask the server where they
     * belong now. Disabled or removed → signed out with the reason; anything
     * else just refreshes the page (e.g. a new role shows its actions).
     */
    const recheckAccess = async () => {
      try {
        const response = await fetch("/api/account/status", { cache: "no-store" });
        const { access } = (await response.json()) as { access?: string };
        const target =
          access === "end-session" ? "/auth/end-session" : access === "pending" ? "/pending" : access === "sign-in" ? "/sign-in" : null;
        if (target) window.location.assign(target);
      } catch {
        // Offline: the next request's own check (requireUser) still applies.
      }
    };

    const handle = (message: MessageEvent<string>) => {
      try {
        const event = JSON.parse(message.data) as ClientEvent;
        if (store.receive(event)) scheduleRefresh();
        if (event.type === "users.changed" && event.you) void recheckAccess();
      } catch (error) {
        console.error("Live updates: unreadable event", error);
      }
    };

    const connect = () => {
      if (stopped) return;
      store.setConnection("connecting");
      source = new EventSource("/api/events");
      source.addEventListener("ready", () => {
        // Anything missed while disconnected is picked up by a refresh.
        if (attempts > 0) scheduleRefresh();
        attempts = 0;
        store.setConnection("live");
      });
      source.addEventListener("lead.changed", handle as EventListener);
      source.addEventListener("lead.hidden", handle as EventListener);
      source.addEventListener("users.changed", handle as EventListener);
      source.addEventListener("leads.imported", handle as EventListener);
      source.addEventListener("call.changed", handle as EventListener);
      source.addEventListener("conversation.changed", handle as EventListener);
      source.addEventListener("task.changed", handle as EventListener);
      source.addEventListener("tasks.summary", handle as EventListener);
      source.addEventListener("mailbox.changed", handle as EventListener);
      source.onerror = () => {
        store.setConnection("offline");
        if (source?.readyState === EventSource.CLOSED) {
          // The browser gave up (e.g. a 401); try again with a growing delay.
          source.close();
          attempts++;
          retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempts));
        } else {
          attempts++;
        }
      };
    };

    connect();
    return () => {
      stopped = true;
      source?.close();
      if (retry) clearTimeout(retry);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [store, router]);

  useBellDayTurn(store);

  return <LeadStoreProvider store={store}>{children}</LeadStoreProvider>;
}

/** Asks the server for this person's bell (GET /api/tasks/summary) and keeps it if it is newer. */
async function recountBell(store: LeadStore): Promise<NotificationSummary | null> {
  try {
    const response = await fetch("/api/tasks/summary", { cache: "no-store" });
    if (!response.ok) return null;
    const { summary } = (await response.json()) as { summary?: NotificationSummary };
    if (!summary) return null;
    store.setTaskSummary(summary);
    return summary;
  } catch {
    // Offline: the stream's next summary (or the next day turn) fixes it.
    return null;
  }
}

/**
 * Unit 3.1b: "due today" is the US Eastern calendar day (unit 3.15), which
 * turns at Eastern midnight without any event. A timer recounts the bell just
 * after it; a tab coming back into view on a new Eastern day (a sleeping laptop's
 * timers are late) recounts at once. If the server's clock is still on the
 * old day, it tries again a little later.
 */
function useBellDayTurn(store: LeadStore) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const recount = async (attempt = 0) => {
      const summary = await recountBell(store);
      if (stopped || attempt >= 3) return;
      if (summary && summary.day !== easternDate(new Date())) {
        retry = setTimeout(() => void recount(attempt + 1), 20_000);
      }
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      const now = new Date();
      const wait = nextEasternMidnight(now).getTime() - now.getTime() + 1000;
      timer = setTimeout(() => {
        void recount();
        schedule();
      }, wait);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const summary = store.taskSummary;
      if (summary && summary.day !== easternDate(new Date())) void recount();
      schedule();
    };

    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (retry) clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [store]);
}

/** Never changed: what a render sees of the live store while it hydrates. */
const HYDRATING_VIEW = new LeadStore();

/**
 * The live store as this render may read it, and its version.
 *
 * Hydration must reproduce the server's HTML exactly, and the server knew
 * nothing of this tab's live changes. But a page's content streams in its own
 * Suspense boundary and can hydrate seconds after the shell, whose
 * LiveProvider has already opened the stream: a teammate's change (or this
 * tab's own) can be in the store by then. Reading it during hydration laid a
 * newer copy of a lead over the server's (another status, a hidden row, a
 * flash), and React threw the server HTML away with a hydration error.
 *
 * So the hooks read the store only through this. While React hydrates,
 * useSyncExternalStore returns the server snapshot (version 0) and the render
 * sees an empty store, exactly as the server did; right after, React re-renders
 * with the real version and the live changes appear. A store whose version is
 * still 0 has never changed, so outside hydration this reads the same thing.
 */
function useStoreView(): { view: LeadStore; version: number } {
  const store = useStore();
  const version = useSyncExternalStore(store.subscribe, store.getSnapshot, () => 0);
  return { view: version === 0 ? HYDRATING_VIEW : store, version };
}

/**
 * The server's leads with live changes laid over them. Leads hidden from this
 * person are dropped; `include` decides whether a changed lead belongs in this
 * list (e.g. still matches the filter), and lets leads the server list didn't
 * have join it.
 */
export function useLiveLeads(
  serverLeads: LeadSummary[],
  include?: (lead: LeadSummary) => boolean,
  { addNew = true }: { addNew?: boolean } = {},
): LeadSummary[] {
  const { view, version } = useStoreView();
  return useMemo(() => {
    void version;
    const ids = new Set(serverLeads.map((l) => l.id));
    const merged = serverLeads
      .filter((l) => !view.isHidden(l.id))
      .map((l) => view.latest(l))
      .filter((l) => !include || include(l));
    if (include && addNew) {
      for (const lead of view.patched()) {
        if (!ids.has(lead.id) && include(lead)) merged.push(lead);
      }
    }
    return merged;
  }, [serverLeads, include, addNew, view, version]);
}

/** Bumps whenever a teammate changes this lead; use as a React key to replay the flash. */
export function useFlashKey(leadId: string): string | undefined {
  return useStoreView().view.flashKey(leadId);
}

/**
 * True once the server has said this person may no longer see the lead (it
 * was reassigned to another rep), until a later change shows it again.
 */
export function useLeadHidden(leadId: string): boolean {
  return useStoreView().view.isHidden(leadId);
}

/** True once the lead was moved to Trash (unit 1.7), until it is restored. */
export function useLeadTrashed(leadId: string): boolean {
  return useStoreView().view.isTrashed(leadId);
}

/**
 * The organization record remembers, for this tab, that it was taken away
 * (`lost`), so the "not found" the server gives on the next refresh can say
 * "no longer yours" instead. Pass the record's id and whether it is lost now.
 */
export function useRememberOrganizationLost(organizationId: string, lost: boolean) {
  const store = useStore();
  useEffect(() => {
    store.setOrganizationLost(organizationId, lost);
  }, [store, organizationId, lost]);
}

/**
 * True when this tab showed the organization's record as "no longer yours".
 * False while hydrating a server-rendered page (a fresh load knows nothing).
 */
export function useOrganizationLost(organizationId: string): boolean {
  const store = useStore();
  return useSyncExternalStore(
    store.subscribe,
    () => store.isOrganizationLost(organizationId),
    () => false,
  );
}

/** Calls `handler` for every lead change this tab hears about. */
export function useLeadChanges(handler: ChangeListener) {
  const store = useStore();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => store.onChange((event) => ref.current(event)), [store]);
}

/** Calls `handler` for every call change this tab hears about (unit 2.3). */
export function useCallChanges(handler: CallListener) {
  const store = useStore();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => store.onCallChange((event) => ref.current(event)), [store]);
}

/** Calls `handler` for every Instantly conversation change this tab hears about (unit 2.9). */
export function useConversationChanges(handler: ConversationListener) {
  const store = useStore();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => store.onConversationChange((event) => ref.current(event)), [store]);
}

/**
 * Calls `handler` for every task change this tab hears about (unit 3.1a):
 * tasks on a lead the person may see, or their own tasks (`mine`).
 */
export function useTaskChanges(handler: TaskListener) {
  const store = useStore();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => store.onTaskChange((event) => ref.current(event)), [store]);
}

/**
 * Run 4 (today-sections.md 2): calls `handler` after any lead or task change
 * this tab hears about, its own included. Does nothing outside the live
 * provider (the sidebar's Today count asks the server again on each).
 */
export function useWorkChanges(handler: () => void) {
  const value = useContext(LiveContext);
  const store = value?.store ?? null;
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    if (!store) return undefined;
    const offLeads = store.onChange(() => ref.current());
    const offTasks = store.onTaskChange(() => ref.current());
    return () => {
      offLeads();
      offTasks();
    };
  }, [store]);
}

/**
 * Calls `handler` whenever the shared mailbox (hunza.k@properlypr.com, unit
 * 2.15) is connected, disconnected or forgotten, on any screen. Does nothing
 * outside the live provider.
 */
export function useMailboxChanges(handler: MailboxListener) {
  const value = useContext(LiveContext);
  const store = value?.store ?? null;
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => (store ? store.onMailboxChange((event) => ref.current(event)) : undefined), [store]);
}

/** For code that changes leads from this tab: announce the change, then apply the reply. */
export function useLocalChanges(): {
  begin: (leadId: string) => void;
  apply: (lead: LeadSummary) => void;
  trash: (leadIds: string[]) => void;
} {
  const store = useStore();
  const begin = useCallback((leadId: string) => store.beginLocal(leadId), [store]);
  const apply = useCallback((lead: LeadSummary) => store.applyLocal(lead), [store]);
  const trash = useCallback((leadIds: string[]) => store.trashLocal(leadIds), [store]);
  return useMemo(() => ({ begin, apply, trash }), [begin, apply, trash]);
}

/** Calls `handler` whenever user management changes (admins: any account; others: their own). */
export function useUsersChanges(handler: UsersListener) {
  const store = useStore();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => store.onUsersChange((event) => ref.current(event)), [store]);
}

const noStore = () => () => {};

/**
 * How many people are waiting for approval, live (admins only). Null until
 * the stream has said, for reps, and outside the workspace. Pass the count
 * the server rendered as `initial` to show it before the stream connects.
 */
export function usePendingUsers(initial: number | null = null): number | null {
  const value = useContext(LiveContext);
  const store = value?.store ?? null;
  // Hydration uses the server snapshot (`initial`, what the server rendered),
  // then React re-renders with the live count, so the HTML always matches.
  return useSyncExternalStore(
    store?.subscribe ?? noStore,
    () => store?.pendingUsers ?? initial,
    () => initial,
  );
}

/**
 * This person's notification bell (unit 3.1b), live. Null on the server, while
 * hydrating and until the stream has sent it, so the count is drawn only in
 * the browser, after hydration (like the clocks), and the HTML always matches.
 */
export function useTaskSummary(): NotificationSummary | null {
  const value = useContext(LiveContext);
  const store = value?.store ?? null;
  return useSyncExternalStore(
    store?.subscribe ?? noStore,
    () => store?.taskSummary ?? null,
    () => null,
  );
}

/** Puts a bell summary this tab received itself (the "seen" action's reply) into the store. */
export function useSetTaskSummary(): (summary: NotificationSummary) => void {
  const store = useStore();
  return useCallback((summary: NotificationSummary) => store.setTaskSummary(summary), [store]);
}

export function useConnection(): { state: ConnectionState; lastRemoteAt: number | null } {
  const { view } = useStoreView();
  return { state: view.connection, lastRemoteAt: view.lastRemoteAt };
}
