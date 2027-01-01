import { eq } from "drizzle-orm";
import { connection } from "next/server";
import { getDb } from "@/db/client";
import { leadFiles } from "@/db/schema";
import { isUuid } from "@/lib/lead-query";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * End-to-end tests and checks by hand only (unit 3.6; see
 * src/server/test-routes.ts: a production build compiles this to "not found").
 *
 * GET  /api/test/files?leadId=<id>            every `lead_files` row of the lead, removed and purged ones
 *                                             included: `{ id, displayName, storageKey, deletedAt, purgedAt }[]`.
 * POST /api/test/files `{ fileId, removedDaysAgo }`  moves a removed file's `deleted_at` back that many days,
 *                                             so the purge job (`files.purge`, run through
 *                                             POST /api/test/jobs) finds it past its 30 days.
 */
export async function GET(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const leadId = new URL(request.url).searchParams.get("leadId");
  if (!isUuid(leadId)) return Response.json({ error: "leadId is required" }, { status: 400 });
  const rows = await (await getDb())
    .select({
      id: leadFiles.id,
      displayName: leadFiles.displayName,
      storageKey: leadFiles.storageKey,
      deletedAt: leadFiles.deletedAt,
      purgedAt: leadFiles.purgedAt,
    })
    .from(leadFiles)
    .where(eq(leadFiles.leadId, leadId));
  return Response.json(rows, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const days = Number(body.removedDaysAgo);
  if (!isUuid(body.fileId) || !Number.isFinite(days)) return Response.json({ error: "fileId and removedDaysAgo are required" }, { status: 400 });
  const db = await getDb();
  const [file] = await db.select({ deletedAt: leadFiles.deletedAt }).from(leadFiles).where(eq(leadFiles.id, body.fileId)).limit(1);
  if (!file?.deletedAt) return Response.json({ error: "no removed file with that id" }, { status: 404 });
  const deletedAt = new Date(Date.now() - days * 24 * 60 * 60_000);
  await db.update(leadFiles).set({ deletedAt }).where(eq(leadFiles.id, body.fileId));
  return Response.json({ fileId: body.fileId, deletedAt: deletedAt.toISOString() });
}
