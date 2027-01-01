import { unstable_rethrow } from "next/navigation";
import { after, connection, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { apiUser, jsonError, sameOrigin } from "@/server/api-auth";
import { listDataExports, startDataExport } from "@/server/data-export";
import { ConflictError, ForbiddenError, isExpectedError } from "@/server/errors";
import { EXPORT_BUILD_JOB, scheduledJob } from "@/server/job-list";
import { runJob } from "@/server/jobs";
import { crmPublicUrl } from "@/server/public-url";

/**
 * The full export (unit 6.4; done rule platform.md 8). Admins only; a rep
 * gets 403 and nothing about exports.
 *
 * GET  /api/exports  the last 10 exports and the one running, with its progress (the Settings card polls it).
 * POST /api/exports  starts an export (409 while one is requested or running). The `exports.build` job is
 *                    then run once straight after the answer, so the build starts at once; the in-app timer
 *                    would otherwise pick it up within 15 seconds.
 */

const ADMINS_ONLY = "Only admins can use the full export.";

function answer(error: unknown): Response {
  unstable_rethrow(error);
  if (error instanceof ForbiddenError) return jsonError(ADMINS_ONLY, 403);
  if (error instanceof ConflictError) return jsonError(error.message, 409);
  if (isExpectedError(error)) return jsonError(error.message, 400);
  throw error;
}

export async function GET() {
  await connection();
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (auth.user.role !== "admin") return jsonError(ADMINS_ONLY, 403);
  try {
    return Response.json(await listDataExports(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return answer(error);
  }
}

export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("An export can only be started from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  if (auth.user.role !== "admin") return jsonError(ADMINS_ONLY, 403);
  try {
    const overview = await startDataExport({ publicUrl: await crmPublicUrl() });
    const job = scheduledJob(EXPORT_BUILD_JOB);
    const userId = auth.user.id;
    if (job) {
      after(async () => {
        try {
          await runJob(await getDb(), job, { trigger: "manual", force: true, userId });
        } catch {
          // The timer picks the request up on its next look.
        }
      });
    }
    return Response.json(overview, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return answer(error);
  }
}
