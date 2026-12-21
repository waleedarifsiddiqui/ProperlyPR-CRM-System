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
 * - GET    /api/test/instantly/campaigns?limit=&starting_after=  list ({ items: [{ id, name, status }] }; unit 2.8)
 * - POST   /api/test/instantly/leads/add                         `{ campaign_id, leads: [lead], idempotency_key }`
 *                                                                → the documented counts (`leads_uploaded`,
 *                                                                `duplicated_leads` for an address already in that
 *                                                                campaign, `created_leads: [{ index, id, email }]`, ...);
 *                                                                a repeated idempotency key answers the first result
 * - GET    /api/test/instantly/emails?lead=&campaign_id=         the emails with that lead address (and campaign),
 *                                                                oldest first ({ items }; unit 2.9)
 * - GET    /api/test/instantly/emails/<id>                       one email (404 when unknown)
 * - POST   /api/test/instantly/emails/reply                      `{ reply_to_uuid, eaccount, subject, body: { text, html } }`
 *                                                                → the new email (ue_type 3, in the replied email's
 *                                                                thread); 404 for an unknown email
 *
 * For the tests (no key needed):
 * - POST /api/test/instantly/test/campaigns `{ campaigns: [{ name, status? }] }` adds campaigns to the fake
 * - POST /api/test/instantly/test/leads     `{ leads: [{ email, campaign }] }` adds leads to the fake
 * - POST /api/test/instantly/test/emails    `{ emails: [Email] }` adds emails (Instantly's Email object;
 *                                           `id`, `thread_id` and `timestamp_email` filled in when missing)
 * - POST /api/test/instantly/test/deliver   `{ payload }` posts the payload to every webhook, as Instantly
 *                                           would, with the headers it was created with; answers what the
 *                                           CRM said
 * - GET  /api/test/instantly/test/state     what the CRM sent, the webhooks, the leads, the campaigns and the emails
 * - POST /api/test/instantly/test/fail-delete `{ email, times }` the next `times` deletes of a lead with that
 *                                           address answer 422 (unit 2.12)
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

interface FakeCampaign {
  id: string;
  name: string;
  status: number;
  /** The sending mailboxes (`email_list`; unit 2.9). */
  email_list?: string[];
}

/** Instantly's Email object, as far as the CRM reads it (unit 2.9). */
type FakeEmail = Record<string, unknown> & { id: string; thread_id: string; lead: string; campaign_id: string | null };

interface FakeState {
  webhooks: FakeWebhook[];
  leads: FakeLead[];
  campaigns: FakeCampaign[];
  emails: FakeEmail[];
  /** Answers already given per idempotency key (`POST /leads/add`). */
  idempotent: Record<string, unknown>;
  requests: { method: string; path: string; body: unknown }[];
  /** Unit 2.12: how many more deletes of a lead with this address (lower case) answer 422. */
  failDeletes: Record<string, number>;
}

const store = globalThis as unknown as { __fakeInstantly?: FakeState };
function state(): FakeState {
  store.__fakeInstantly ??= { webhooks: [], leads: [], campaigns: [], emails: [], idempotent: {}, requests: [], failDeletes: {} };
  store.__fakeInstantly.failDeletes ??= {};
  // A dev server started before unit 2.8 kept a state without these.
  store.__fakeInstantly.campaigns ??= [];
  store.__fakeInstantly.idempotent ??= {};
  store.__fakeInstantly.emails ??= [];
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
    return json({ requests: s.requests, webhooks: s.webhooks.map(shown), leads: s.leads, campaigns: s.campaigns, emails: s.emails });
  }
  if (route === "test/campaigns" && method === "POST") {
    const body = await readJson(request);
    const list = Array.isArray(body.campaigns) ? body.campaigns : [];
    const added: FakeCampaign[] = [];
    for (const item of list) {
      const c = item as Record<string, unknown>;
      if (typeof c.name !== "string") continue;
      const campaign: FakeCampaign = { id: randomUUID(), name: c.name, status: typeof c.status === "number" ? c.status : 1 };
      if (Array.isArray(c.email_list)) campaign.email_list = c.email_list.filter((m): m is string => typeof m === "string");
      s.campaigns.push(campaign);
      added.push(campaign);
    }
    return json({ campaigns: added });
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
  if (route === "test/emails" && method === "POST") {
    const body = await readJson(request);
    const list = Array.isArray(body.emails) ? body.emails : [];
    const added: FakeEmail[] = [];
    for (const item of list) {
      const e = item as Record<string, unknown>;
      if (typeof e.lead !== "string") continue;
      const email: FakeEmail = {
        ...e,
        id: typeof e.id === "string" ? e.id : randomUUID(),
        thread_id: typeof e.thread_id === "string" ? e.thread_id : randomUUID(),
        lead: e.lead,
        campaign_id: typeof e.campaign_id === "string" ? e.campaign_id : null,
        timestamp_email: typeof e.timestamp_email === "string" ? e.timestamp_email : new Date().toISOString(),
      };
      s.emails.push(email);
      added.push(email);
    }
    return json({ emails: added });
  }
  if (route === "test/fail-delete" && method === "POST") {
    // Unit 2.12: the next `times` deletes of a lead with this address answer 422.
    const body = await readJson(request);
    if (typeof body.email === "string") s.failDeletes[body.email.toLowerCase()] = typeof body.times === "number" ? body.times : 1;
    return json({ ok: true });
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
  if (route === "campaigns" && method === "GET") {
    return json({ items: s.campaigns, next_starting_after: null });
  }
  if (route === "leads/add" && method === "POST") {
    const key = typeof body?.idempotency_key === "string" ? body.idempotency_key : null;
    if (key && s.idempotent[key]) return json(s.idempotent[key]);
    const campaignId = typeof body?.campaign_id === "string" ? body.campaign_id : null;
    if (!campaignId || !s.campaigns.some((c) => c.id === campaignId)) {
      return json({ statusCode: 404, error: "Not Found", message: "Campaign not found" }, 404);
    }
    const list = Array.isArray(body?.leads) ? (body.leads as Record<string, unknown>[]) : [];
    const answer = {
      status: "success",
      total_sent: list.length,
      leads_uploaded: 0,
      in_blocklist: 0,
      blocklist_used: null,
      duplicated_leads: 0,
      skipped_count: 0,
      invalid_email_count: 0,
      incomplete_count: 0,
      duplicate_email_count: 0,
      remaining_in_plan: 1000,
      created_leads: [] as { index: number; id: string; email: string }[],
    };
    list.forEach((item, index) => {
      const email = typeof item.email === "string" ? item.email.trim() : "";
      if (!email.includes("@")) {
        answer.invalid_email_count++;
        return;
      }
      if (s.leads.some((l) => l.email.toLowerCase() === email.toLowerCase() && l.campaign === campaignId)) {
        answer.duplicated_leads++;
        return;
      }
      const lead = { id: randomUUID(), email, campaign: campaignId };
      s.leads.push(lead);
      answer.leads_uploaded++;
      answer.created_leads.push({ index, id: lead.id, email });
    });
    if (key) s.idempotent[key] = answer;
    return json(answer);
  }
  if (route === "emails" && method === "GET") {
    const query = new URL(request.url).searchParams;
    const lead = (query.get("lead") ?? "").toLowerCase();
    const campaign = query.get("campaign_id");
    const items = s.emails
      .filter((e) => e.lead.toLowerCase() === lead && (!campaign || e.campaign_id === campaign))
      .sort((a, b) => String(a.timestamp_email).localeCompare(String(b.timestamp_email)));
    return json({ items, next_starting_after: null });
  }
  if (route === "emails/reply" && method === "POST") {
    const original = s.emails.find((e) => e.id === body?.reply_to_uuid);
    if (!original) return json({ statusCode: 404, error: "Not Found", message: "Email not found" }, 404);
    const content = body?.body && typeof body.body === "object" ? (body.body as Record<string, unknown>) : {};
    const sent: FakeEmail = {
      id: randomUUID(),
      thread_id: original.thread_id,
      lead: original.lead,
      campaign_id: original.campaign_id,
      eaccount: body?.eaccount,
      from_address_email: body?.eaccount,
      to_address_email_list: original.from_address_email,
      subject: body?.subject,
      body: { text: content.text, html: content.html },
      ue_type: 3,
      is_auto_reply: 0,
      timestamp_email: new Date().toISOString(),
    };
    s.emails.push(sent);
    return json(sent);
  }
  const emailId = /^emails\/([0-9a-f-]+)$/i.exec(route);
  if (emailId && method === "GET") {
    const email = s.emails.find((e) => e.id === emailId[1]);
    return email ? json(email) : json({ statusCode: 404, error: "Not Found", message: "Email not found" }, 404);
  }
  const leadId = /^leads\/([0-9a-f-]+)$/i.exec(route);
  if (leadId && method === "DELETE") {
    const index = s.leads.findIndex((l) => l.id === leadId[1]);
    if (index < 0) return json({ statusCode: 404, error: "Not Found", message: "Lead not found" }, 404);
    const address = s.leads[index].email.toLowerCase();
    if ((s.failDeletes[address] ?? 0) > 0) {
      // Unit 2.12: a refusing Instantly, for the failure tests.
      s.failDeletes[address]--;
      return json({ statusCode: 422, error: "Unprocessable Entity", message: "Lead can't be deleted right now" }, 422);
    }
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
