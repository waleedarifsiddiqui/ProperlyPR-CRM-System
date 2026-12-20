"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { N8nKeyView } from "@/lib/n8n-types";
import { isExpectedError } from "@/server/errors";
import { createN8nKey, revokeN8nKey } from "@/server/n8n-keys";

/**
 * Server Actions for Settings → N8N (unit 2.5). Thin wrappers: each server
 * function runs `requireAdmin()` itself, so a rep calling one directly is
 * refused. Refusals come back as `{ ok: false, error }` for the page to show.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("N8N key action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function createN8nKeyAction(workflowName: string): Promise<ActionResult<{ key: N8nKeyView; secret: string }>> {
  return run(() => createN8nKey(workflowName));
}

export async function revokeN8nKeyAction(keyId: string): Promise<ActionResult<N8nKeyView>> {
  return run(() => revokeN8nKey(keyId));
}
