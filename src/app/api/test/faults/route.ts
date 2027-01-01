import { connection } from "next/server";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";
import { isTestFault, setTestFault } from "@/server/test-faults";

/**
 * End-to-end tests only (see src/server/test-routes.ts).
 *
 * POST /api/test/faults { name: "today-work", on: boolean } makes the named
 * code path fail as a broken query would (src/server/test-faults.ts), so a
 * test can check what the page shows when its data can't be loaded.
 */
export async function POST(request: Request) {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const body = (await request.json().catch(() => ({}))) as { name?: unknown; on?: unknown };
  if (!isTestFault(body.name)) return Response.json({ error: "unknown fault" }, { status: 400 });
  setTestFault(body.name, body.on === true);
  return Response.json({ name: body.name, on: body.on === true });
}
