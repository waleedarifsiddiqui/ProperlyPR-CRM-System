import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import { decodeCsv, IMPORT_MAX_BYTES } from "@/lib/org-import";
import { apiUser, jsonError } from "@/server/api-auth";
import { ForbiddenError, isExpectedError } from "@/server/errors";
import { importOrganizations, previewOrganizationImport } from "@/server/imports";

/**
 * POST /api/imports?step=preview|import&name=<file name>: the CSV import
 * (unit 1.4). The body is the file itself (text/csv), not FormData, so it is
 * read as a stream and refused as soon as it passes 10 MB
 * (node_modules/next/dist/docs/app/guides/backend-for-frontend.md, "Receive
 * uploads in a Route Handler"). A route handler rather than a Server Action
 * because Server Action bodies are limited to 1 MB.
 *
 * Every approved user (admins and reps, user decision 2026-12-19): 401 when
 * signed out, pending or disabled; the server functions run `requireUser()`
 * again and apply what a rep's import may touch (src/server/imports.ts). A
 * request from another site is refused (the browser sends Origin on
 * cross-site POSTs).
 */

const TOO_LARGE = "The file is larger than 10 MB. Split it into smaller files and import them one at a time.";

async function readLimited(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > IMPORT_MAX_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > IMPORT_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return decodeCsv(bytes);
}

function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  await connection();
  if (!sameOrigin(request)) return jsonError("Imports can only be started from the CRM itself.", 403);
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const step = request.nextUrl.searchParams.get("step");
  if (step !== "preview" && step !== "import") return jsonError("Unknown import step.", 400);
  const fileName = request.nextUrl.searchParams.get("name") ?? "upload.csv";

  const text = await readLimited(request);
  if (text === null) return jsonError(TOO_LARGE, 413);

  try {
    const body =
      step === "preview"
        ? await previewOrganizationImport({ fileName, text })
        : await importOrganizations({ fileName, text });
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ForbiddenError) return jsonError(error.message, 403);
    if (isExpectedError(error)) return jsonError(error.message, 400);
    console.error("CSV import failed", error);
    return jsonError("The import didn't finish and nothing was saved. Try again; if it keeps failing, tell an admin.", 500);
  }
}
