import { createHmac, randomUUID } from "node:crypto";

/**
 * JustCall webhook deliveries for tests (unit 2.1), shared by Vitest and
 * Playwright. Signs requests the way JustCall's docs describe, written here
 * independently of src/server/justcall.ts so the tests don't check the code
 * against itself (https://developer.justcall.io/docs/dynamic-webhook-signatures):
 *
 *   payload   = `${secret}|${encodeURIComponent(webhook_url)}|${type}|${x-justcall-request-timestamp}`
 *   signature = hex(HMAC-SHA256(key = secret, payload))
 *
 * The docs' worked example is checked in tests/unit/justcall.test.ts.
 */

export function signJustCall(secret: string, webhookUrl: string, type: string, timestamp: string): string {
  const payload = [secret, encodeURIComponent(webhookUrl), type, timestamp].join("|");
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/** "2026-12-19 17:08:22": the timestamp format in JustCall's sample headers (UTC). */
export function justCallTimestamp(at: Date = new Date()): string {
  return at.toISOString().slice(0, 19).replace("T", " ");
}

export interface DeliveryOptions {
  secret: string;
  webhookUrl: string;
  at?: Date;
  /** Sign with this instead of the real secret (a wrong-secret test). */
  signWith?: string;
}

/** The headers JustCall sends with a delivery of `type`. */
export function justCallHeaders(type: string, { secret, webhookUrl, at, signWith }: DeliveryOptions): Record<string, string> {
  const timestamp = justCallTimestamp(at);
  return {
    "content-type": "application/json",
    "x-justcall-signature": signJustCall(signWith ?? secret, webhookUrl, type, timestamp),
    "x-justcall-signature-version": "v1",
    "x-justcall-request-timestamp": timestamp,
  };
}

/** A "Call completed in JustCall" body, shaped like the docs' sample. */
export function callCompletedBody(
  webhookUrl: string,
  call: {
    id: number | string;
    contactNumber: string;
    agentEmail?: string;
    agentName?: string;
    direction?: "Incoming" | "Outgoing";
    date?: string;
    time?: string;
    duration?: number;
    disposition?: string;
    notes?: string;
    /** JustCall's recording URL; "" for a call with no recording. */
    recording?: string;
    requestId?: string;
  },
) {
  return {
    request_id: call.requestId ?? randomUUID(),
    webhook_url: webhookUrl,
    url_id: "65d31ef34b883328abcd",
    type: "call.completed",
    metadata: {},
    data: {
      id: call.id,
      call_sid: `CA${String(call.id)}`,
      contact_number: call.contactNumber,
      contact_name: "Pat Doe",
      contact_email: "pat@example.org",
      justcall_number: "12135660100",
      justcall_line_name: "Sales Line",
      agent_id: 278726578,
      agent_name: call.agentName ?? "Agent Smith",
      agent_email: call.agentEmail ?? "agent@properlypr.com",
      agent_active: "Active",
      call_date: call.date ?? "2026-12-19",
      call_time: call.time ?? "14:34:13",
      call_user_date: call.date ?? "2026-12-19",
      call_user_time: "09:34:13",
      cost_incurred: 0.065,
      call_info: {
        direction: call.direction ?? "Outgoing",
        type: "answered",
        missed_call_reason: "",
        status: "Unarchived",
        disposition: call.disposition ?? "",
        notes: call.notes ?? "",
        rating: "0",
        recording: call.recording ?? "https://callingservice.justcall.io/api/create_s3presigned_url.php?recsid=RE0001",
        recording_child: "",
        voicemail_transcription: "",
        call_traits: [],
      },
      call_duration: {
        friendly_duration: "00:10:33",
        queue_wait_time: 0,
        ring_time: 10,
        hold_time: 0,
        wrap_up_time: 10,
        total_duration: call.duration ?? 633,
        conversation_time: call.duration ?? 633,
        handle_time: 643,
      },
    },
  };
}

/** A "Call updated in JustCall" body: the call id and the changed fields only. */
export function callUpdatedBody(
  webhookUrl: string,
  call: { id: number | string; disposition?: string; notes?: string; requestId?: string },
) {
  const info: Record<string, string> = { type: "answered", rating: "5" };
  if (call.disposition !== undefined) info.disposition = call.disposition;
  if (call.notes !== undefined) info.notes = call.notes;
  return {
    request_id: call.requestId ?? randomUUID(),
    webhook_url: webhookUrl,
    url_id: "65d31ef34b883328abcd",
    type: "call.updated",
    metadata: {},
    data: { id: call.id, call_sid: `CA${String(call.id)}`, cost_incurred: 0.069, call_info: info },
  };
}
