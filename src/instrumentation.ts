/**
 * Runs once when a Next.js server instance starts (`next start`, `next dev`),
 * before it handles requests.
 *
 * Installs the live-updates transport (src/server/live-transport.ts): Postgres
 * LISTEN/NOTIFY when DATABASE_URL is set, so changes reach browsers on every
 * server instance; the in-process bus otherwise. Node.js runtime only (it
 * opens a `pg` connection), and not while `next build` prerenders pages.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { installLiveTransport } = await import("./server/live-transport");
  installLiveTransport();
}
