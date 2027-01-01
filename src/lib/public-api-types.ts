/**
 * What Settings → API keys and Settings → Webhooks show (unit 6.2;
 * src/server/api-keys.ts, src/server/webhooks.ts). Types only, so client
 * components can import them. Dates are ISO strings.
 */

/** The events a webhook can subscribe to, in the order the form lists them (the same list as `WEBHOOK_EVENTS` in the schema). */
export const WEBHOOK_EVENT_NAMES = [
  "lead.created",
  "lead.status_changed",
  "lead.rep_assigned",
  "call.logged",
  "email.reply_received",
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number];

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventName, string> = {
  "lead.created": "Lead created",
  "lead.status_changed": "Status changed",
  "lead.rep_assigned": "Rep assigned",
  "call.logged": "Call logged",
  "email.reply_received": "Reply received",
};

export interface ApiRequestView {
  id: string;
  method: string;
  path: string;
  status: number;
  ms: number;
  at: string;
}

export interface ApiKeyView {
  id: string;
  name: string;
  /** The key's first characters ("ppr_AbCdEfGh"); the key itself is never shown again. */
  keyPrefix: string;
  createdAt: string;
  createdByName: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
  /** The key's latest 20 requests, newest first. */
  requests: ApiRequestView[];
}

export interface WebhookDeliveryView {
  id: string;
  event: string;
  test: boolean;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  createdAt: string;
  lastAttemptAt: string | null;
  /** When the next try is due (pending only). */
  nextAt: string | null;
  responseStatus: number | null;
  /** The first 500 characters of the answer. */
  responseBody: string | null;
  lastError: string | null;
}

export interface WebhookView {
  id: string;
  url: string;
  events: WebhookEventName[];
  active: boolean;
  /** The secret's first characters, to tell secrets apart. */
  secretPrefix: string;
  createdAt: string;
  createdByName: string | null;
  /** The latest 20 deliveries, newest first. */
  deliveries: WebhookDeliveryView[];
}
