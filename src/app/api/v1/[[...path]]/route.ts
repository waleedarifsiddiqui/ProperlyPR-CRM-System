import { connection } from "next/server";
import { handlePublicApi } from "@/server/public-api-handler";

/**
 * The public read API (unit 6.2): `GET /api/v1/<resource>` and
 * `GET /api/v1/<resource>/<id>`. Machine to machine, so there is no session:
 * every request needs `Authorization: Bearer <key>` with a key an admin made
 * on Settings → API keys. Everything else is in
 * src/server/public-api-handler.ts; how to use it: docs/api.md. Other
 * methods are answered 405 (and logged): the API never writes.
 */

/** The caller's address as the hosting proxy reports it (the same rule as the N8N endpoint's). */
function clientIp(request: Request): string | null {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim() || null;
  return null;
}

async function handle(request: Request, { params }: RouteContext<"/api/v1/[[...path]]">): Promise<Response> {
  await connection();
  const { path } = await params;
  return handlePublicApi({
    method: request.method,
    url: new URL(request.url),
    headers: request.headers,
    path: path ?? [],
    ip: clientIp(request),
  });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
// Defined so it is refused (405) and logged like the others, instead of Next.js answering it by itself.
export const OPTIONS = handle;
