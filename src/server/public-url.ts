import { headers } from "next/headers";

/**
 * The CRM's public address, for links the CRM writes into other systems
 * (unit 2.8: the record link in an Instantly lead's custom variables; Export
 * to JustCall has its own copy in src/app/actions/justcall.ts): `AUTH_URL`
 * (each environment's public URL, docs/deployment.md). A production build
 * never takes it from the request's Host headers (a request could make those
 * say anything); without `AUTH_URL` there is no link. Locally (`npm run dev`,
 * tests) the address the request came to.
 */
export async function crmPublicUrl(): Promise<string | null> {
  const configured = process.env.AUTH_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production") return null;
  try {
    const list = await headers();
    const host = list.get("x-forwarded-host") ?? list.get("host");
    if (!host) return null;
    const proto = list.get("x-forwarded-proto")?.split(",")[0]?.trim() || (host.startsWith("localhost") ? "http" : "https");
    return `${proto}://${host}`;
  } catch {
    return null;
  }
}
