"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import type { JustCallExportResult } from "@/lib/justcall-export";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { exportLeadsToJustCall } from "@/server/justcall-export";

/**
 * Export to JustCall (unit 2.4), from the bulk bar (Organizations, Interested)
 * and from the record and the slide-over. A thin wrapper: the server function
 * runs `requireUser()`, the visibility check and the outreach guard for every
 * lead (do-not-call and paused leads are never sent, done rules 2 and 5), so
 * calling this directly can't get round them.
 */
export async function exportToJustCallAction(leadIds: string[]): Promise<ActionResult<JustCallExportResult>> {
  try {
    const data = await exportLeadsToJustCall(leadIds, { baseUrl: await publicUrl() });
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Export to JustCall failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The export didn't run. Check your connection and try again." };
  }
}

/**
 * The CRM's public address for the record link written into JustCall's
 * notes: `AUTH_URL` (each environment's public URL, docs/deployment.md). A
 * production build never takes it from the request's Host headers (a
 * request could make those say anything); without `AUTH_URL` the note has no
 * link. Locally (`npm run dev`, tests) the address the request came to.
 */
async function publicUrl(): Promise<string | null> {
  const configured = process.env.AUTH_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production") return null;
  const list = await headers();
  const host = list.get("x-forwarded-host") ?? list.get("host");
  if (!host) return null;
  const proto = list.get("x-forwarded-proto")?.split(",")[0]?.trim() || (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}
