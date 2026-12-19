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
    /** `call_info.type` (unit 2.3b): "answered" by default; "missed", "voicemail", ... */
    callType?: string;
    /** `call_info.missed_call_reason`, e.g. "Call arrived after your working hours". */
    missedReason?: string;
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
        type: call.callType ?? "answered",
        missed_call_reason: call.missedReason ?? "",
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

/**
 * A "Call AI report generated" body (unit 2.3), shaped like the docs' sample
 * (https://developer.justcall.io/docs/call-events): the call object again,
 * plus `justcall_ai` with the summary, transcript, sentiment, score, moments
 * and tags. `family: "sales_dialer"` sends `sd.call_ai_generated`, whose
 * call id is `call_id` and whose report may carry `action_items`.
 */
export function callAiReportBody(
  webhookUrl: string,
  call: {
    id: number | string;
    family?: "justcall" | "sales_dialer";
    contactNumber?: string;
    summary?: string;
    /** [speaker, sentence] pairs; timings are made up, five seconds apart. */
    transcript?: [number, string][];
    sentiment?: string;
    score?: number;
    moments?: string[];
    tags?: string[];
    actionItems?: string[];
    /** Send this `justcall_ai` block as is (an empty one, say). */
    rawAi?: Record<string, unknown>;
    disposition?: string;
    requestId?: string;
  },
) {
  const salesDialer = call.family === "sales_dialer";
  const ai = call.rawAi ?? {
    call_moments: call.moments ?? ["Pricing"],
    call_score: call.score ?? 7,
    tags: call.tags ?? ["Follow-up"],
    call_score_parameters: {},
    manual_call_score: 0,
    customer_sentiment: call.sentiment ?? "Positive",
    call_transcription: (call.transcript ?? [
      [0, "Hi, this is Agent Smith from ProperlyPR."],
      [1, "Hello, yes, I got your email."],
    ]).map(([speaker, sentence], i) => ({
      speaker_id: speaker,
      sentence,
      timestamp: { starttime: i * 5, endtime: i * 5 + 4 },
    })),
    call_summary: call.summary ?? "The client wants a quote for a press release next month.",
    ...(salesDialer ? { action_items: call.actionItems ?? ["Send the quote"] } : {}),
  };
  return {
    request_id: call.requestId ?? randomUUID(),
    webhook_url: webhookUrl,
    url_id: "65d31ef34b883328abcd",
    type: salesDialer ? "sd.call_ai_generated" : "jc.call_ai_generated",
    metadata: {},
    data: {
      ...(salesDialer ? { call_id: call.id } : { id: call.id }),
      call_sid: `CA${String(call.id)}`,
      contact_number: call.contactNumber ?? "+1 212-555-0100",
      agent_email: "agent@properlypr.com",
      call_date: "2026-12-19",
      call_time: "14:34:13",
      call_info: {
        direction: "Outgoing",
        type: "answered",
        disposition: call.disposition ?? "",
        notes: "",
        recording: "https://callingservice.justcall.io/api/create_s3presigned_url.php?recsid=RE0001",
      },
      justcall_ai: ai,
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
