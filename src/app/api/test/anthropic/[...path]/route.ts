import { randomBytes } from "node:crypto";
import { connection } from "next/server";
import { SCORING_SYSTEM_PROMPT } from "@/lib/call-scoring";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * A fake Claude API for the end-to-end tests only (unit 3.7b; see
 * src/server/test-routes.ts: a production build compiles this to "not
 * found"). The Playwright server points `ANTHROPIC_API_BASE_URL` here
 * (src/server/ai-draft.ts honours it only where the test routes are on), so
 * the real SDK runs end to end without ever reaching api.anthropic.com.
 *
 * - POST /api/test/anthropic/v1/messages   the Messages API: the stand-in key must be sent (Bearer or x-api-key);
 *                                          answers a finished turn whose text is the JSON `{ subject, body }`
 *                                          a test set up for a word in the prompt (`test/answer`), else a plain
 *                                          default; every request is recorded
 *
 * Unit 4.6: a call-scoring request (its system prompt is `SCORING_SYSTEM_PROMPT`) is answered with the
 * scoring JSON instead: a fixed summary, two objections, every listed question asked except the last one
 * (so 3 of 4), and speaker 0 as the rep, unless a test set up `{ match, json }` for it.
 *
 * For the tests:
 * - POST /api/test/anthropic/test/answer   `{ match, subject, body, stopReason? }`: the answer to the next
 *                                          request whose prompt contains `match` (a word unique to the test);
 *                                          or `{ match, json, stopReason? }`: that JSON (any object) as the answer
 * - GET  /api/test/anthropic/test/state    the requests received (model, max_tokens, output_config, system,
 *                                          messages, which fields were sent), newest last
 *
 * Kept in memory for the life of the dev server.
 */

interface FakeAnswer {
  match: string;
  subject: string;
  body: string;
  /** Unit 4.6: a whole JSON answer (a call score) instead of a subject and body. */
  json: Record<string, unknown> | null;
  stopReason: string;
  used: boolean;
}

interface FakeState {
  answers: FakeAnswer[];
  requests: { at: string; apiKeyOk: boolean; fields: string[]; body: Record<string, unknown> }[];
}

const store = globalThis as unknown as { __fakeAnthropic?: FakeState };
function state(): FakeState {
  store.__fakeAnthropic ??= { answers: [], requests: [] };
  return store.__fakeAnthropic;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function promptText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages
    .map((m) => {
      const content = (m as { content?: unknown }).content;
      return typeof content === "string" ? content : JSON.stringify(content ?? "");
    })
    .join("\n");
}

/** Unit 4.6: the default call score: every listed question asked but the last, two objections, speaker 0 the rep. */
function defaultScore(prompt: string): Record<string, unknown> {
  const ids = [...prompt.matchAll(/<question id="([^"]*)">/g)].map((m) => m[1]);
  return {
    summary: "The rep introduced ProperlyPR's press coverage service, asked about the organization's goals and agreed to send details by email.",
    objections: [
      { objection: "Price", how_it_was_handled: "The rep explained the packages and offered a smaller starting option." },
      { objection: "Timing", how_it_was_handled: "The rep suggested a follow-up call next month." },
    ],
    questions: ids.map((id, i) => ({ id, asked: i < ids.length - 1, evidence: i < ids.length - 1 ? "The rep asked this early in the call." : "" })),
    rep_speaker: 0,
  };
}

async function handle(request: Request, path: string[]): Promise<Response> {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const route = path.join("/");
  const s = state();

  if (route === "test/state" && request.method === "GET") return json({ requests: s.requests });
  if (route === "test/answer" && request.method === "POST") {
    const body = await readJson(request);
    const answerJson = body.json && typeof body.json === "object" && !Array.isArray(body.json) ? (body.json as Record<string, unknown>) : null;
    if (typeof body.match !== "string" || !body.match || (!answerJson && (typeof body.subject !== "string" || typeof body.body !== "string"))) {
      return json({ error: "match, and subject and body (or json), are required" }, 400);
    }
    s.answers.push({
      match: body.match,
      subject: typeof body.subject === "string" ? body.subject : "",
      body: typeof body.body === "string" ? body.body : "",
      json: answerJson,
      stopReason: typeof body.stopReason === "string" ? body.stopReason : "end_turn",
      used: false,
    });
    return json({ ok: true });
  }

  if (route === "v1/messages" && request.method === "POST") {
    // @anthropic-ai/sdk 1.x sends the key as `Authorization: Bearer <key>`;
    // older releases sent `x-api-key`. Either is the stand-in key or nothing.
    const expected = process.env.ANTHROPIC_API_KEY;
    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
    const apiKeyOk = Boolean(expected) && (request.headers.get("x-api-key") === expected || bearer === expected);
    const body = await readJson(request);
    s.requests.push({ at: new Date().toISOString(), apiKeyOk, fields: Object.keys(body).sort(), body });
    if (!apiKeyOk) {
      return json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401);
    }
    const prompt = promptText(body);
    const answer = s.answers.find((a) => !a.used && prompt.includes(a.match));
    if (answer) answer.used = true;
    const scoring = typeof body.system === "string" && body.system.startsWith(SCORING_SYSTEM_PROMPT.slice(0, 60));
    const text = JSON.stringify(
      answer?.json
        ? answer.json
        : answer
          ? { subject: answer.subject, body: answer.body }
          : scoring
            ? defaultScore(prompt)
            : { subject: "Following up on our call", body: "Hi,\n\nThank you for your time on the phone today.\n\nBest,\nProperlyPR" },
    );
    return json({
      id: `msg_${randomBytes(12).toString("hex")}`,
      type: "message",
      role: "assistant",
      model: typeof body.model === "string" ? body.model : "unknown",
      content: [{ type: "text", text, citations: null }],
      stop_reason: answer?.stopReason ?? "end_turn",
      stop_sequence: null,
      usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: Math.ceil(text.length / 4) },
    });
  }

  return json({ type: "error", error: { type: "not_found_error", message: `No fake for ${request.method} ${route}` } }, 404);
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}

export async function POST(request: Request, context: Context) {
  return handle(request, (await context.params).path);
}
