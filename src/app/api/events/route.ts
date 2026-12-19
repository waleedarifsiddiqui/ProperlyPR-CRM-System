import { connection } from "next/server";
import { getDb } from "@/db/client";
import { apiUser } from "@/server/api-auth";
import { eventForViewer, formatSse, subscribeToEvents } from "@/server/events";
import type { Viewer } from "@/server/lead-access";
import { findUserById } from "@/server/users";

/**
 * GET /api/events: a server-sent-events stream of lead changes for the
 * signed-in user (done rule 1). Each event is filtered for this person by
 * `eventForViewer` (src/server/events.ts), so a rep never receives another
 * rep's leads. Every 20 seconds a comment line keeps proxies from closing the
 * connection, and the user's row is read again: someone disabled, sent back to
 * pending or removed loses the stream, and a change of role applies at once.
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
  let stop = () => {};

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

      const unsubscribe = subscribeToEvents((event) => {
        const forViewer = eventForViewer(event, viewer);
        if (forViewer) send(formatSse(forViewer));
      });

      const heartbeat = setInterval(async () => {
        send(": keep-alive\n\n");
        try {
          const row = await findUserById(await getDb(), viewer.id);
          if (!row || row.status !== "approved") stop();
          else viewer = { id: row.id, role: row.role };
        } catch (error) {
          console.error("Live updates: could not re-check the user", error);
        }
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
