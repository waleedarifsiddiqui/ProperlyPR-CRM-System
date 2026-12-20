import { randomUUID } from "node:crypto";
import { connection } from "next/server";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * A fake Instantly API v2 for the end-to-end tests only (unit 2.7; see
 * src/server/test-routes.ts: a production build compiles this to "not
 * found"). The Playwright server points `INSTANTLY_API_BASE_URL` here, so
 * Settings → Instantly and the unsubscribe follow-up run end to end without
 * ever calling the real api.instantly.ai.
 *
 * The API (Bearer `INSTANTLY_API_KEY`, else 401 like the real one):
 * - GET    /api/test/instantly/webhooks?limit=&starting_after=   list ({ items, next_starting_after })
 * - POST   /api/test/instantly/webhooks                          create (keeps the custom `headers`, which
 *                                                                the real API never shows again either)
 * - DELETE /api/test/instantly/webhooks/<id>                     delete (404 when unknown)
 * - GET    /api/test/instantly/webhooks/event-types              { event_types: [{ id, label, type }] }
 * - POST   /api/test/instantly/leads/list                        `{ contacts: [email] }` → { items }
 * - DELETE /api/test/instantly/leads/<id>                        delete (404 when unknown)
 *
 * For the tests (no key needed):
 * - POST /api/test/instantly/test/leads     `{ leads: [{ email, campaign }] }` adds leads to the fake
 * - POST /api/test/instantly/test/deliver   `{ payload }` posts the payload to every webhook, as Instantly
 *                                           would, with the headers it was created with; answers what the
 *                                           CRM said
 * - GET  /api/test/instantly/test/state     what the CRM sent, the webhooks and the leads
 *
 * Everything is kept in memory for the life of the dev server.
 */

interface FakeWebhook {
  id: string;
  name: string | null;
  target_hook_url: string;
  event_type: string;
  status: number;
  timestamp_created: string;
  headers: Record<string, string>;
}

interface FakeLead {
  id: string;
  email: string;
  campaign: string | null;
}

interface FakeState {
  webhooks: FakeWebhook[];
  leads: FakeLead[];
  requests: { method: string; path: string; body: unknown }[];
}

const store = globalThis as unknown as { __fakeInstantly?: FakeState };
function state(): FakeState {
  store.__fakeInstantly ??= { webhooks: [], leads: [], requests: [] };
  return store.__fakeInstantly;
}

const EVENT_TYPES = [
  "email_sent",
  "email_opened",
  "email_link_clicked",
  "reply_received",
  "email_bounced",
  "lead_unsubscribed",
  "campaign_completed",
  "lead_interested",
  "lead_not_interested",
  "lead_meeting_booked",
];

function authorized(request: Request): boolean {
  const key = process.env.INSTANTLY_API_KEY ?? "";
  return key !== "" && request.headers.get("authorization") === `Bearer ${key}`;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const shown = ({ headers: _headers, ...hook }: FakeWebhook) => {
  void _headers;
  return hook;
};

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function handle(request: Request, path: string[]): Promise<Response> {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const route = path.join("/");
  const s = state();
  const method = request.method;

  // --- For the tests -------------------------------------------------------------
  if (route === "test/state" && method === "GET") {
    return json({ requests: s.requests, webhooks: s.webhooks.map(shown), leads: s.leads });
  }
  if (route === "test/leads" && method === "POST") {
    const body = await readJson(request);
    const list = Array.isArray(body.leads) ? body.leads : [];
    const added: FakeLead[] = [];
    for (const item of list) {
      const l = item as Record<string, unknown>;
      if (typeof l.email !== "string") continue;
      const lead = { id: randomUUID(), email: l.email, campaign: typeof l.campaign === "string" ? l.campaign : null };
      s.leads.push(lead);
      added.push(lead);
    }
    return json({ leads: added });
  }
  if (route === "test/deliver" && method === "POST") {
    const body = await readJson(request);
    const results: { status: number; body: unknown }[] = [];
    for (const hook of s.webhooks.filter((w) => w.status === 1)) {
      const response = await fetch(hook.target_hook_url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...hook.headers },
        body: JSON.stringify(body.payload ?? {}),
      });
      results.push({ status: response.status, body: await response.json().catch(() => null) });
    }
    return json({ deliveries: results });
  }

  // --- The API -------------------------------------------------------------------
  if (!authorized(request)) return json({ statusCode: 401, error: "Unauthorized", message: "Invalid API key" }, 401);
  const body = method === "POST" ? await readJson(request) : null;
  // Never record the custom headers: they carry the webhook's secret.
  const recorded = body && "headers" in body ? { ...body, headers: "[hidden]" } : body;
  s.requests.push({ method, path: route, body: recorded });

  if (route === "webhooks/event-types" && method === "GET") {
    return json({ event_types: EVENT_TYPES.map((id) => ({ id, label: id.replace(/_/g, " "), type: "standard" })) });
  }
  if (route === "webhooks" && method === "GET") {
    return json({ items: s.webhooks.map(shown), next_starting_after: null });
  }
  if (route === "webhooks" && method === "POST") {
    if (typeof body?.target_hook_url !== "string" || !/^https?:\/\//.test(body.target_hook_url)) {
      return json({ statusCode: 400, error: "Bad Request", message: "body/target_hook_url must match format \"uri\"" }, 400);
    }
    const hook: FakeWebhook = {
      id: randomUUID(),
      name: typeof body.name === "string" ? body.name : null,
      target_hook_url: body.target_hook_url,
      event_type: typeof body.event_type === "string" ? body.event_type : "all_events",
      status: 1,
      timestamp_created: new Date().toISOString(),
      headers: body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : {},
    };
    s.webhooks.push(hook);
    return json(shown(hook));
  }
  const webhookId = /^webhooks\/([0-9a-f-]+)$/i.exec(route);
  if (webhookId && method === "DELETE") {
    const index = s.webhooks.findIndex((w) => w.id === webhookId[1]);
    if (index < 0) return json({ statusCode: 404, error: "Not Found", message: "Webhook not found" }, 404);
    const [gone] = s.webhooks.splice(index, 1);
    return json(shown(gone));
  }
  if (route === "leads/list" && method === "POST") {
    const contacts = Array.isArray(body?.contacts) ? body.contacts.map((c) => String(c).toLowerCase()) : [];
    const items = s.leads.filter((l) => contacts.includes(l.email.toLowerCase()));
    return json({ items, next_starting_after: null });
  }
  const leadId = /^leads\/([0-9a-f-]+)$/i.exec(route);
  if (leadId && method === "DELETE") {
    const index = s.leads.findIndex((l) => l.id === leadId[1]);
    if (index < 0) return json({ statusCode: 404, error: "Not Found", message: "Lead not found" }, 404);
    const [gone] = s.leads.splice(index, 1);
    return json(gone);
  }
  return json({ statusCode: 404, error: "Not Found", message: "Not found" }, 404);
}

type Context = RouteContext<"/api/test/instantly/[...path]">;

export async function GET(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}

export async function POST(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}

export async function DELETE(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}
