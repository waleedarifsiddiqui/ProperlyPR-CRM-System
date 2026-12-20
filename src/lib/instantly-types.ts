/** What Settings → Instantly shows (unit 2.7; src/server/instantly-settings.ts). */

/** The CRM's own subscription in Instantly (a row of `instantly_webhooks`, still connected). */
export interface InstantlyConnectionView {
  id: string;
  /** Instantly's webhook id. */
  instantlyId: string;
  eventType: string;
  targetUrl: string;
  createdAt: string;
  createdByName: string | null;
  /**
   * As Instantly reports it now: "active", "disabled" (Instantly stopped
   * delivering, `disableReason` says why), "missing" (no longer in
   * Instantly), or "unknown" (Instantly couldn't be asked).
   */
  remoteState: "active" | "disabled" | "missing" | "unknown";
  disableReason: string | null;
}

/** A webhook in the Instantly workspace that the CRM didn't create (shown so an admin can spot old ones). */
export interface InstantlyOtherWebhookView {
  id: string;
  name: string | null;
  targetUrl: string | null;
  eventType: string | null;
  active: boolean;
}

export interface InstantlyEventView {
  type: string;
  /** What the CRM does with it, in a few words. */
  effect: string;
}

export interface InstantlyDeliveryView {
  id: string;
  eventType: string | null;
  leadEmail: string | null;
  outcome: "processed" | "ignored" | "refused" | "error";
  httpStatus: number;
  detail: string | null;
  /** "removed", "none" or "failed", for an unsubscribe's removal from Instantly's campaigns. */
  campaignRemoval: string | null;
  at: string;
}

export interface InstantlyOverview {
  /** INSTANTLY_API_KEY is set on this server. */
  configured: boolean;
  /** The address Instantly is told to post to; null when this server doesn't know its public URL. */
  webhookUrl: string | null;
  connections: InstantlyConnectionView[];
  others: InstantlyOtherWebhookView[];
  /** Why Instantly's own list couldn't be read, if it couldn't. */
  remoteError: string | null;
  events: InstantlyEventView[];
  /** The latest deliveries, refused ones included. */
  deliveries: InstantlyDeliveryView[];
}
