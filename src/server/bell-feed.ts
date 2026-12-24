import type { NotificationSummary } from "@/lib/task-summary";
import { formatSse, touchesTaskSummary, type WorkspaceEvent } from "./events";

/**
 * The notification bell on one live stream (unit 3.1b; done rule tasks.md 5:
 * "live, without refresh"). `GET /api/events` makes one per stream:
 *
 * - `first()` counts the bell when the stream opens; the stream sends it
 *   (`snapshot: true`) right after `ready`, like the admins' pending count. A
 *   reconnect is a new stream, so it gets a fresh count too.
 * - `onEvent()` gets every event the server publishes; one that may move this
 *   person's bell (`touchesTaskSummary`) counts it again and sends it as a
 *   `tasks.summary` event. Unit 3.2a: the summary carries the person's
 *   notifications too, so a `notification.changed` naming them (given one,
 *   or read one on another screen) re-sends it the same way (done rule
 *   notifications.md 3).
 *
 * Counts run one at a time: an event that arrives while one is running asks
 * for one more run after it, so the last summary sent always reflects the
 * last change, and a burst of events costs at most two queries. A failed
 * count is logged; the bell keeps its last number until the next change.
 */
export interface BellFeed {
  first(): Promise<string | null>;
  onEvent(event: WorkspaceEvent): void;
  /** Counts again and sends it, whatever happened (e.g. the person's role changed, so `canOpen` may have). */
  recount(): void;
  /** Resolves when no count is running (tests). */
  idle(): Promise<void>;
}

export function createBellFeed({
  viewerId,
  load,
  send,
  log = console,
}: {
  viewerId: () => string;
  load: () => Promise<NotificationSummary>;
  send: (text: string) => void;
  log?: Pick<Console, "error">;
}): BellFeed {
  let leadIds: ReadonlySet<string> = new Set();
  let running: Promise<void> | null = null;
  let again = false;

  const format = (summary: NotificationSummary, snapshot: boolean) => {
    // The leads the panel names, tasks' and (unit 3.2a) notifications': a change to one may change its row.
    leadIds = new Set([
      ...summary.items.map((item) => item.leadId),
      ...(summary.notifications?.items ?? []).flatMap((n) => (n.leadId ? [n.leadId] : [])),
    ]);
    return formatSse({ type: "tasks.summary", id: crypto.randomUUID(), summary, ...(snapshot ? { snapshot: true } : {}) });
  };

  const run = async () => {
    do {
      again = false;
      try {
        send(format(await load(), false));
      } catch (error) {
        log.error("Live updates: could not count the notification bell", error);
      }
    } while (again);
    running = null;
  };

  const recount = () => {
    if (running) {
      again = true;
      return;
    }
    running = run();
  };

  return {
    async first() {
      try {
        return format(await load(), true);
      } catch (error) {
        log.error("Live updates: could not count the notification bell", error);
        return null;
      }
    },
    onEvent(event) {
      if (touchesTaskSummary(event, viewerId(), leadIds)) recount();
    },
    recount,
    async idle() {
      while (running) await running;
    },
  };
}
