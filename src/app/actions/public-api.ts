"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult } from "@/lib/lead-types";
import type { ApiKeyView, WebhookView } from "@/lib/public-api-types";
import { createApiKey, revokeApiKey } from "@/server/api-keys";
import { isExpectedError } from "@/server/errors";
import {
  createWebhook,
  deleteWebhook,
  retryWebhookDelivery,
  sendWebhookTest,
  setWebhookActive,
  updateWebhook,
  type WebhookInput,
} from "@/server/webhooks";

/**
 * Server Actions for Settings → API keys and Settings → Webhooks (unit 6.2).
 * Thin wrappers: each server function runs `requireAdmin()` itself, so a rep
 * calling one directly is refused. Refusals come back as `{ ok: false, error }`.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("API key or webhook action failed", error);
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function createApiKeyAction(name: string): Promise<ActionResult<{ key: ApiKeyView; secret: string }>> {
  return run(() => createApiKey(name));
}

export async function revokeApiKeyAction(keyId: string): Promise<ActionResult<ApiKeyView>> {
  return run(() => revokeApiKey(keyId));
}

export async function createWebhookAction(input: WebhookInput): Promise<ActionResult<{ webhook: WebhookView; secret: string | null }>> {
  return run(() => createWebhook(input));
}

export async function updateWebhookAction(webhookId: string, input: { url: string; events: string[] }): Promise<ActionResult<WebhookView>> {
  return run(() => updateWebhook(webhookId, input));
}

export async function setWebhookActiveAction(webhookId: string, active: boolean): Promise<ActionResult<WebhookView>> {
  return run(() => setWebhookActive(webhookId, active));
}

export async function deleteWebhookAction(webhookId: string): Promise<ActionResult<null>> {
  return run(async () => {
    await deleteWebhook(webhookId);
    return null;
  });
}

export async function sendWebhookTestAction(webhookId: string): Promise<ActionResult<WebhookView>> {
  return run(() => sendWebhookTest(webhookId));
}

export async function retryWebhookDeliveryAction(deliveryId: string): Promise<ActionResult<WebhookView>> {
  return run(() => retryWebhookDelivery(deliveryId));
}
