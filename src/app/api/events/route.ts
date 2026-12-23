import { connection } from "next/server";
import { getDb } from "@/db/client";
import { apiUser } from "@/server/api-auth";
import { createBellFeed } from "@/server/bell-feed";
import { eventForViewer, formatSse, subscribeToEvents } from "@/server/events";
import type { Viewer } from "@/server/lead-access";
import { loadNotificationSummary } from "@/server/task-summary";
import { countPendingUsers, findUserById } from "@/server/users";

/**
 * GET /api/events: a server-sent-events stream of lead changes for the
 * signed-in user (done rule 1). Each event is filtered for this person by
 * `eventForViewer` (src/server/events.ts), so a rep never receives another
 * rep's leads. Every 20 seconds a comment line keeps proxies from closing the
 * connection, and the user's row is read again: someone disabled, sent back to
 * pending or removed loses the stream, and a change of role applies at once.
 *
 * User management (unit 1.3): admins get the number of people waiting for
 * approval when the stream opens and whenever it changes (`users.changed`);
 * a person whose own account an admin changes is told at once (`you: true`)
 * so their screens re-check their access without waiting for the heartbeat.
 *
 * Notification bell (unit 3.1b): everyone gets their bell's summary
 * (`tasks.summary`) when the stream opens, and again after each event that
 * may move it (src/server/bell-feed.ts), counted for this person here, so it
 * needs no extra request from the browser and never travels over NOTIFY.
 *
 * The browser's EventSource reconnects by itself (after `retry` ms).
 */
const HEARTBEAT_MS = 20_000;

export async function GET(request: Request) {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  let viewer: Viewer = { id: auth.user.id, role: auth.user.role };
  const encoder = new TextEncoder();
  const db = await getDb();
  // Admins start with the number of people waiting for approval (the badge on
  // Settings); later changes arrive as users.changed events.
  const snapshot = async (): Promise<string> =>
    formatSse({
      type: "users.changed",
      id: crypto.randomUUID(),
      pendingCount: viewer.role === "admin" ? await countPendingUsers(db) : null,
      subjectId: null,
      you: false,
      snapshot: true,
    });
  const firstSnapshot = await snapshot();
  let stop = () => {};
  let sendText: (text: string) => void = () => {};
  // Unit 3.1b: the viewer's notification bell, counted now and after every change that may move it.
  const bell = createBellFeed({
    viewerId: () => viewer.id,
    load: () => loadNotificationSummary(db, viewer),
    send: (text) => sendText(text),
  });
  const firstBell = await bell.first();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      sendText = send;

      /** Reads the viewer's row again: closes the stream if they lost access. */
      const recheck = async () => {
        try {
          const row = await findUserById(db, viewer.id);
          if (!row || row.status !== "approved") {
            stop();
          } else {
            const roleChanged = row.role !== viewer.role;
            viewer = { id: row.id, role: row.role, canAssignReps: row.canAssignReps };
            // Made an admin (or a rep) since the stream opened: fix the badge.
            if (roleChanged) {
              send(await snapshot());
              // Which bell rows they may open (`canOpen`) depends on the role too.
              bell.recount();
            }
          }
        } catch (error) {
          console.error("Live updates: could not re-check the user", error);
        }
      };

      const unsubscribe = subscribeToEvents((event) => {
        const forViewer = eventForViewer(event, viewer);
        if (forViewer) {
          send(formatSse(forViewer));
          if (forViewer.type === "users.changed" && forViewer.you) void recheck();
        }
        bell.onEvent(event);
      });

      const heartbeat = setInterval(() => {
        send(": keep-alive\n\n");
        void recheck();
      }, HEARTBEAT_MS);

      stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      request.signal.addEventListener("abort", stop);

      send("retry: 3000\n\n");
      send("event: ready\ndata: {}\n\n");
      send(firstSnapshot);
      if (firstBell) send(firstBell);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      // Ask reverse proxies (nginx and friends) not to buffer the stream.
      "X-Accel-Buffering": "no",
    },
  });
}
