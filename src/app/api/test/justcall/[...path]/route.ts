import { connection } from "next/server";
import { areTestRoutesEnabled, testRouteNotFound } from "@/server/test-routes";

/**
 * A fake JustCall contacts API for the end-to-end tests only (unit 2.4; see
 * src/server/test-routes.ts: a production build compiles this to "not found").
 * The Playwright server points `JUSTCALL_API_BASE_URL` here, so Export to
 * JustCall runs end to end without ever calling the real api.justcall.io.
 *
 * - GET  /api/test/justcall/v2.1/contacts?contact_number=…  list by number
 * - GET  /api/test/justcall/v2.1/contacts/<id>               one contact, its notes included
 * - POST /api/test/justcall/v2.1/contacts                    create
 * - PUT  /api/test/justcall/v2.1/contacts                    update by id
 * - DELETE /api/test/justcall/v2.1/contacts?id=…             delete by id (unit 2.12; 404 when unknown)
 * - POST /api/test/justcall/test/contacts                    add a contact (for a fixture to link to)
 * - POST /api/test/justcall/test/fail-delete `{ id, times }` the next `times` deletes of it answer 422
 * - GET  /api/test/justcall/requests                         what the CRM sent, and the contacts (for assertions)
 *
 * Notes work as on the live API (unit 2.4c): a create's `notes` string is the
 * first note, and each `notes: [{ note }]` an update sends is added to the
 * contact's list, never replacing it; each note has an id and a `created_at`.
 *
 * Click-to-call (unit 2.6) opens JustCall rather than calling its API; the
 * Playwright server points `JUSTCALL_DIALER_URL` and `JUSTCALL_APP_CALL_URL`
 * here, so what a browser opened is recorded too (path `dialer` or `app/call`,
 * the number in `query`, `rawQuery` as sent):
 * - GET  /api/test/justcall/dialer?numbers=+1…   stands in for app.justcall.io/dialer (a small page)
 * - GET  /api/test/justcall/app/call?number=+1…  stands in for justcall://app/call (204, so the
 *                                                 page that opened it stays, as with an app link)
 *
 * The embedded dialer (unit 2.6b) can't load JustCall's frame in the tests;
 * its fake (src/components/dialer/fake-dialer-client.ts) reports each number
 * it was handed:
 * - POST /api/test/justcall/sdk/dial?number=%2B1…   recorded with path `sdk/dial` (204)
 *
 * Sales Dialer campaigns (unit 2.16), answering in the shapes seen on the
 * live API (2026-12-30: `assigned_to_id.team_members[{ id, name, email }]`,
 * status "Remaining"/"Completed", 400 "not present in the account" for a
 * number Sales Dialer has no contact for):
 * - GET    /api/test/justcall/v2.1/sales_dialer/campaigns?status=active|all&contact_number=…&page=
 * - POST   /api/test/justcall/v2.1/sales_dialer/campaigns/contact   `{ campaign_id, phone_number, name, email }`
 * - DELETE /api/test/justcall/v2.1/sales_dialer/campaigns/contact?campaign_id=&contact_id=|phone_number=
 * - POST   /api/test/justcall/test/dialer-campaigns `{ campaigns: [{ name, agentEmails, status? }] }`
 *          makes campaigns (and clears the CRM's cached list); answers `{ campaigns: [{ id, name }] }`
 * - POST   /api/test/justcall/test/dialer-contacts `{ campaignId, phone, name?, email?, company?, status? }`
 *          puts a number in a campaign (unit 2.17: with the contact's details)
 * - GET    /api/test/justcall/v2.1/sales_dialer/campaigns/contacts?campaign_id=&page=&per_page=&order=  (unit 2.17)
 * - POST   /api/test/justcall/test/fail-dialer-remove `{ campaignId, times }` the next `times` removals answer 422
 * - GET    /api/test/justcall/requests also returns `dialerCampaigns`
 * - POST   /api/test/justcall/v2.1/sales_dialer/campaigns `{ name, country_code, type? }`   create (unit 3.24):
 *          400 without a name or country_code; answers `{ status: "success", data: <campaign> }`,
 *          assigned to `JUSTCALL_FAKE_OWNER_EMAIL` when set (JustCall's account owner), else to nobody
 * - POST   /api/test/justcall/test/fail-dialer-create `{ times, status?, message? }` the next `times`
 *          creates answer with that status (422 by default) and nothing is created
 * - POST   /api/test/justcall/test/fail-dialer-add `{ times, status?, message? }` the next `times`
 *          adds to a campaign answer with that status (422 by default) and nothing is added (unit 3.24)
 *
 * It answers like the real API was seen to (401 `{"status":"failed","message":"Unauthorized"}`
 * without the right key, 400 "Contact not found" for an unknown id) and keeps
 * everything in memory for the life of the dev server.
 */

interface FakeDialerCampaign {
  id: number;
  name: string;
  status: "Remaining" | "Completed";
  type: string;
  assigned_to_id: { team_members: { id: number; name: string; email: string }[] };
  /** The Sales Dialer contacts in it, by id. */
  contactIds: number[];
}

interface FakeDialerContact {
  id: number;
  name: string;
  phone_number: string;
  email: string;
  /** Unit 2.17: sent as a "Company" custom field. */
  company?: string;
  /** Unit 2.17: Sales Dialer's status ("Active" when not set). */
  status?: string;
}

interface FakeContact {
  id: number;
  first_name: string;
  last_name: string;
  name: string;
  contact_number: string;
  email: string;
  company: string;
  notes: { id: number; note: string; created_at: string }[];
  parent_contact_id: number | null;
  agent_id: number;
}

interface FakeState {
  nextId: number;
  contacts: FakeContact[];
  requests: { method: string; path: string; query: Record<string, string>; rawQuery?: string; body: unknown }[];
  /** Unit 2.12: how many more deletes of a contact (by id) answer 422. */
  failDeletes: Record<string, number>;
  /** Unit 2.16: Sales Dialer. */
  dialerCampaigns: FakeDialerCampaign[];
  dialerContacts: FakeDialerContact[];
  /** Unit 2.16: how many more removals from a campaign (by id) answer 422. */
  failDialerRemovals: Record<string, number>;
  /** Unit 3.24: how many more campaign creates fail, and with what. */
  failDialerCreates?: { times: number; status: number; message: string };
  /** Unit 3.24: how many more adds to a campaign fail, and with what. */
  failDialerAdds?: { times: number; status: number; message: string };
}

const store = globalThis as unknown as { __fakeJustCall?: FakeState };
function state(): FakeState {
  store.__fakeJustCall ??= {
    nextId: 5000,
    contacts: [],
    requests: [],
    failDeletes: {},
    dialerCampaigns: [],
    dialerContacts: [],
    failDialerRemovals: {},
  };
  // A dev server started before units 2.12 and 2.16 kept a state without them.
  store.__fakeJustCall.failDeletes ??= {};
  store.__fakeJustCall.dialerCampaigns ??= [];
  store.__fakeJustCall.dialerContacts ??= [];
  store.__fakeJustCall.failDialerRemovals ??= {};
  return store.__fakeJustCall;
}

/** A campaign as JustCall's list answers with it. */
function dialerView(c: FakeDialerCampaign) {
  const { contactIds, ...rest } = c;
  return { ...rest, contacts_count: { uploaded: contactIds.length, imported: 0, duplicate_contacts: 0, without_phone_number: 0, deleted: 0 } };
}

/** Unit 2.16: the fake's Sales Dialer endpoints; null when the route isn't one of them. */
async function handleDialer(request: Request, route: string, url: URL, s: FakeState): Promise<Response | null> {
  if (route === "test/dialer-campaigns" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { campaigns?: { name?: unknown; agentEmails?: unknown; status?: unknown }[] } | null;
    const made = (body?.campaigns ?? []).map((c) => {
      const campaign: FakeDialerCampaign = {
        id: s.nextId++,
        name: text(c.name) || "Campaign",
        status: c.status === "Completed" ? "Completed" : "Remaining",
        type: "PowerDial",
        assigned_to_id: {
          team_members: (Array.isArray(c.agentEmails) ? c.agentEmails : []).map((email) => ({
            id: s.nextId++,
            name: text(email).split("@")[0],
            email: text(email),
          })),
        },
        contactIds: [],
      };
      s.dialerCampaigns.push(campaign);
      return { id: campaign.id, name: campaign.name };
    });
    // The CRM keeps the list for a minute; a test that has just made campaigns wants them seen.
    const { resetDialerCampaignCache } = await import("@/server/sales-dialer");
    resetDialerCampaignCache();
    return Response.json({ campaigns: made }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "test/dialer-contacts" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as {
      campaignId?: unknown;
      phone?: unknown;
      name?: unknown;
      email?: unknown;
      company?: unknown;
      status?: unknown;
    } | null;
    const campaign = s.dialerCampaigns.find((c) => c.id === Number(body?.campaignId));
    if (!campaign) return Response.json({ error: "no such campaign" }, { status: 404 });
    const phone = `+1${digits(body?.phone)}`;
    let contact = s.dialerContacts.find((c) => digits(c.phone_number) === digits(phone));
    if (!contact) {
      contact = { id: s.nextId++, name: "Already there", phone_number: phone, email: "" };
      s.dialerContacts.push(contact);
    }
    // Unit 2.17: a contact loaded into the campaign in JustCall directly, with its details.
    if (typeof body?.name === "string") contact.name = body.name;
    if (typeof body?.email === "string") contact.email = body.email;
    if (typeof body?.company === "string") contact.company = body.company;
    if (typeof body?.status === "string") contact.status = body.status;
    if (!campaign.contactIds.includes(contact.id)) campaign.contactIds.push(contact.id);
    return Response.json({ contact }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "test/fail-dialer-create" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { times?: unknown; status?: unknown; message?: unknown } | null;
    s.failDialerCreates = {
      times: typeof body?.times === "number" ? body.times : 1,
      status: typeof body?.status === "number" ? body.status : 422,
      message: text(body?.message) || "You have reached the maximum number of campaigns allowed on your plan.",
    };
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "test/fail-dialer-add" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { times?: unknown; status?: unknown; message?: unknown } | null;
    s.failDialerAdds = {
      times: typeof body?.times === "number" ? body.times : 1,
      status: typeof body?.status === "number" ? body.status : 422,
      message: text(body?.message) || "The contact couldn't be added to the campaign.",
    };
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "test/fail-dialer-remove" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { campaignId?: unknown; times?: unknown } | null;
    s.failDialerRemovals[String(body?.campaignId)] = typeof body?.times === "number" ? body.times : 1;
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (
    route !== "v2.1/sales_dialer/campaigns" &&
    route !== "v2.1/sales_dialer/campaigns/contact" &&
    route !== "v2.1/sales_dialer/campaigns/contacts"
  ) {
    return null;
  }
  if (!authorized(request)) return Response.json({ status: "failed", message: "Unauthorized" }, { status: 401 });

  // Unit 2.17: a campaign's contacts, oldest first with `order=asc` (JustCall's
  // reference, sales_dialer_campaign_contacts_list_v21; company as a custom field).
  if (route === "v2.1/sales_dialer/campaigns/contacts" && request.method === "GET") {
    s.requests.push({ method: "GET", path: route, query: Object.fromEntries(url.searchParams), body: null });
    const campaign = s.dialerCampaigns.find((c) => c.id === Number(url.searchParams.get("campaign_id")));
    if (!campaign) return Response.json({ status: "failed", message: "Campaign not found" }, { status: 404, headers: rateHeaders() });
    const page = Number(url.searchParams.get("page") ?? "0") || 0;
    const perPage = Math.min(100, Number(url.searchParams.get("per_page") ?? "10") || 10);
    const ordered = campaign.contactIds
      .map((id) => s.dialerContacts.find((d) => d.id === id))
      .filter((d): d is FakeDialerContact => Boolean(d));
    if (url.searchParams.get("order") !== "asc") ordered.reverse();
    const data = ordered.slice(page * perPage, (page + 1) * perPage).map((d) => ({
      id: d.id,
      name: d.name,
      email: d.email,
      phone_number: d.phone_number,
      status: d.status ?? "Active",
      progress_status: "Undialed",
      added_to_campaign_at: "2026-12-30 10:00:00",
      custom_fields: d.company ? [{ key: 1, label: "Company", type: "text", value: d.company }] : [],
    }));
    const more = (page + 1) * perPage < ordered.length;
    return Response.json(
      {
        status: "success",
        count: data.length,
        total_count: ordered.length,
        current_page: page,
        per_page: perPage,
        next_page_link: more ? `${url.origin}${url.pathname}?page=${page + 1}` : "",
        prev_page_link: "",
        data,
      },
      { headers: rateHeaders() },
    );
  }

  // Unit 3.24: create a campaign (sales_dialer_create_campaign_v21: `name` and `country_code` required).
  if (route === "v2.1/sales_dialer/campaigns" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    s.requests.push({ method: "POST", path: route, query: {}, body });
    const failing = s.failDialerCreates;
    if (failing && failing.times > 0) {
      failing.times--;
      return Response.json({ status: "failed", message: failing.message }, { status: failing.status, headers: rateHeaders() });
    }
    const name = text(body?.name).trim();
    if (!name) return Response.json({ status: "failed", message: "The name field is required." }, { status: 400, headers: rateHeaders() });
    if (!text(body?.country_code).trim()) {
      return Response.json({ status: "failed", message: "The country code field is required." }, { status: 400, headers: rateHeaders() });
    }
    const owner = process.env.JUSTCALL_FAKE_OWNER_EMAIL?.trim();
    const campaign: FakeDialerCampaign = {
      id: s.nextId++,
      name,
      status: "Remaining",
      type: text(body?.type) || "Autodial",
      assigned_to_id: { team_members: owner ? [{ id: s.nextId++, name: owner.split("@")[0], email: owner }] : [] },
      contactIds: [],
    };
    s.dialerCampaigns.push(campaign);
    return Response.json({ status: "success", data: dialerView(campaign) }, { headers: rateHeaders() });
  }

  if (route === "v2.1/sales_dialer/campaigns" && request.method === "GET") {
    s.requests.push({ method: "GET", path: route, query: Object.fromEntries(url.searchParams), body: null });
    const status = url.searchParams.get("status") ?? "";
    const number = url.searchParams.get("contact_number");
    let list = s.dialerCampaigns.filter((c) => (status === "all" ? true : status === "active" ? c.status === "Remaining" : true));
    if (number !== null) {
      // As live: ten digits alone, or a number Sales Dialer has no contact for, is refused.
      const contact = /^\+?1\d{10}$/.test(number) ? s.dialerContacts.find((c) => digits(c.phone_number) === digits(number)) : undefined;
      if (!contact) {
        return Response.json(
          { status: "failed", error: "The entered contact_number is not present in the account." },
          { status: 400, headers: rateHeaders() },
        );
      }
      list = list.filter((c) => c.contactIds.includes(contact.id));
    }
    const page = Number(url.searchParams.get("page") ?? "0") || 0;
    const perPage = Math.min(50, Number(url.searchParams.get("per_page") ?? "10") || 10);
    const data = list.slice(page * perPage, (page + 1) * perPage).map(dialerView);
    const more = (page + 1) * perPage < list.length;
    return Response.json(
      {
        status: "success",
        count: data.length,
        total_count: list.length,
        current_page: page,
        per_page: perPage,
        next_page_link: more ? `${url.origin}${url.pathname}?page=${page + 1}` : "",
        prev_page_link: "",
        data,
      },
      { headers: rateHeaders() },
    );
  }

  if (route === "v2.1/sales_dialer/campaigns/contact" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    s.requests.push({ method: "POST", path: route, query: {}, body });
    const failingAdd = s.failDialerAdds;
    if (failingAdd && failingAdd.times > 0) {
      failingAdd.times--;
      return Response.json({ status: "failed", message: failingAdd.message }, { status: failingAdd.status, headers: rateHeaders() });
    }
    const campaign = s.dialerCampaigns.find((c) => c.id === Number(body?.campaign_id));
    if (!campaign) return Response.json({ status: "failed", message: "Campaign not found" }, { status: 404, headers: rateHeaders() });
    const phone = text(body?.phone_number);
    if (!/^\+?1?\d{10}$/.test(phone)) return Response.json({ status: "failed", message: "Invalid phone number" }, { status: 400 });
    let contact = s.dialerContacts.find((c) => digits(c.phone_number) === digits(phone));
    if (!contact) {
      contact = { id: s.nextId++, name: "", phone_number: `+1${digits(phone)}`, email: "" };
      s.dialerContacts.push(contact);
    }
    // Existing contact: updated with the details sent (JustCall's docs).
    if (text(body?.name)) contact.name = text(body?.name);
    if (text(body?.email)) contact.email = text(body?.email);
    if (!campaign.contactIds.includes(contact.id)) campaign.contactIds.push(contact.id);
    return Response.json({ status: "success", data: { ...contact, status: "Active" } }, { headers: rateHeaders() });
  }

  if (route === "v2.1/sales_dialer/campaigns/contact" && request.method === "DELETE") {
    s.requests.push({ method: "DELETE", path: route, query: Object.fromEntries(url.searchParams), body: null });
    const campaignId = url.searchParams.get("campaign_id") ?? "";
    if ((s.failDialerRemovals[campaignId] ?? 0) > 0) {
      s.failDialerRemovals[campaignId]--;
      return Response.json({ status: "failed", message: "Contact can't be removed right now" }, { status: 422, headers: rateHeaders() });
    }
    const campaign = s.dialerCampaigns.find((c) => c.id === Number(campaignId));
    if (!campaign) return Response.json({ status: "failed", message: "Campaign not found" }, { status: 404, headers: rateHeaders() });
    const byId = url.searchParams.get("contact_id");
    const byPhone = url.searchParams.get("phone_number");
    const contact = byId
      ? s.dialerContacts.find((c) => c.id === Number(byId))
      : byPhone
        ? s.dialerContacts.find((c) => digits(c.phone_number) === digits(byPhone))
        : undefined;
    if (!contact || !campaign.contactIds.includes(contact.id)) {
      return Response.json({ status: "failed", message: "Contact not found in the campaign" }, { status: 404, headers: rateHeaders() });
    }
    campaign.contactIds = campaign.contactIds.filter((id) => id !== contact.id);
    return Response.json({ status: "success" }, { headers: rateHeaders() });
  }
  return Response.json({ status: "failed", message: "Method not allowed" }, { status: 405 });
}

/** A note as JustCall lists it: an id and "yyyy-mm-dd hh:mm:ss". */
function newNote(s: FakeState, note: string) {
  return { id: s.nextId++, note, created_at: new Date().toISOString().slice(0, 19).replace("T", " ") };
}

const digits = (value: unknown) => (typeof value === "string" ? value.replace(/\D/g, "").slice(-10) : "");
const text = (value: unknown) => (typeof value === "string" ? value : "");
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function authorized(request: Request): boolean {
  const expected = `${process.env.JUSTCALL_API_KEY ?? ""}:${process.env.JUSTCALL_API_SECRET ?? ""}`;
  return expected !== ":" && request.headers.get("authorization") === expected;
}

function rateHeaders(): HeadersInit {
  return {
    "x-rate-limit-burst-limit": "60",
    "x-rate-limit-burst-remaining": "59",
    "x-rate-limit-burst-reset": "60",
    "x-rate-limit-limit": "3600",
    "x-rate-limit-remaining": "3599",
    "x-rate-limit-reset": "3600",
  };
}

async function handle(request: Request, path: string[]): Promise<Response> {
  await connection();
  if (!areTestRoutesEnabled()) return testRouteNotFound();
  const route = path.join("/");
  const url = new URL(request.url);
  const s = state();

  if (route === "requests" && request.method === "GET") {
    return Response.json(
      {
        requests: s.requests,
        contacts: s.contacts,
        dialerCampaigns: s.dialerCampaigns.map((c) => ({
          id: c.id,
          name: c.name,
          phones: c.contactIds.map((id) => s.dialerContacts.find((d) => d.id === id)?.phone_number ?? ""),
        })),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const dialer = await handleDialer(request, route, url, s);
  if (dialer) return dialer;
  if ((route === "dialer" || route === "app/call") && request.method === "GET") {
    s.requests.push({ method: "GET", path: route, query: Object.fromEntries(url.searchParams), rawQuery: url.search, body: null });
    if (route === "app/call") return new Response(null, { status: 204 });
    return new Response(
      `<!doctype html><title>Fake JustCall dialer</title><p data-fake-dialer>Fake JustCall dialer: ${escapeHtml(url.search)}</p>`,
      { headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
    );
  }
  if (route === "test/contacts" && request.method === "POST") {
    // Unit 2.12: a contact already in JustCall (as an export would have made), for a fixture to link to.
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const contact: FakeContact = {
      id: s.nextId++,
      first_name: text(body?.first_name) || "Test",
      last_name: text(body?.last_name),
      name: `${text(body?.first_name) || "Test"} ${text(body?.last_name)}`.trim(),
      contact_number: text(body?.contact_number),
      email: "",
      company: text(body?.company),
      notes: [],
      parent_contact_id: null,
      agent_id: 1,
    };
    s.contacts.push(contact);
    return Response.json({ contact }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "test/fail-delete" && request.method === "POST") {
    // Unit 2.12: the next `times` deletes of this contact answer 422, as a refusing JustCall would.
    const body = (await request.json().catch(() => null)) as { id?: unknown; times?: unknown } | null;
    s.failDeletes[String(body?.id)] = typeof body?.times === "number" ? body.times : 1;
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "sdk/dial" && request.method === "POST") {
    // The embedded dialer's fake (unit 2.6b) reports each number it was handed.
    s.requests.push({ method: "POST", path: route, query: Object.fromEntries(url.searchParams), rawQuery: url.search, body: null });
    return new Response(null, { status: 204 });
  }
  const byId = /^v2\.1\/contacts\/(\d+)$/.exec(route);
  if (route !== "v2.1/contacts" && !(byId && request.method === "GET")) {
    return Response.json({ status: "failed", message: "Not found" }, { status: 404 });
  }
  if (!authorized(request)) return Response.json({ status: "failed", message: "Unauthorized" }, { status: 401 });

  if (byId) {
    s.requests.push({ method: "GET", path: route, query: Object.fromEntries(url.searchParams), body: null });
    const contact = s.contacts.find((c) => c.id === Number(byId[1]));
    if (!contact) return Response.json({ status: "failed", message: "Contact not found" }, { status: 400, headers: rateHeaders() });
    return Response.json({ status: "success", data: [contact] }, { headers: rateHeaders() });
  }

  if (request.method === "DELETE") {
    // Unit 2.12: `DELETE /v2.1/contacts?id=` (no body), as JustCall documents it.
    const id = url.searchParams.get("id") ?? "";
    s.requests.push({ method: "DELETE", path: route, query: Object.fromEntries(url.searchParams), body: null });
    if ((s.failDeletes[id] ?? 0) > 0) {
      s.failDeletes[id]--;
      return Response.json({ status: "failed", message: "Contact can't be deleted right now" }, { status: 422, headers: rateHeaders() });
    }
    const index = s.contacts.findIndex((c) => c.id === Number(id));
    if (index === -1) return Response.json({ status: "failed", message: "Contact not found" }, { status: 404, headers: rateHeaders() });
    s.contacts.splice(index, 1);
    return Response.json({ status: "success" }, { headers: rateHeaders() });
  }

  const body = request.method === "GET" ? null : ((await request.json().catch(() => null)) as Record<string, unknown> | null);
  s.requests.push({ method: request.method, path: route, query: Object.fromEntries(url.searchParams), body });

  if (request.method === "GET") {
    const number = digits(url.searchParams.get("contact_number"));
    const data = number ? s.contacts.filter((c) => digits(c.contact_number) === number) : s.contacts.slice(0, 50);
    return Response.json(
      { status: "success", count: data.length, current_page: 0, per_page: 50, next_page_link: "", prev_page_link: "", data },
      { headers: rateHeaders() },
    );
  }
  if (!body) return Response.json({ status: "failed", message: "Invalid JSON" }, { status: 400 });

  if (request.method === "POST") {
    if (!text(body.first_name) || !text(body.contact_number)) {
      return Response.json({ status: "failed", message: "first_name and contact_number are required" }, { status: 400 });
    }
    const contact: FakeContact = {
      id: s.nextId++,
      first_name: text(body.first_name),
      last_name: text(body.last_name),
      name: `${text(body.first_name)} ${text(body.last_name)}`.trim(),
      contact_number: text(body.contact_number),
      email: text(body.email),
      company: text(body.company),
      notes: text(body.notes) ? [newNote(s, text(body.notes))] : [],
      parent_contact_id: null,
      agent_id: 1,
    };
    s.contacts.push(contact);
    return Response.json({ status: "success", data: [contact] }, { headers: rateHeaders() });
  }

  if (request.method === "PUT") {
    const contact = s.contacts.find((c) => c.id === Number(body.id));
    if (!contact) return Response.json({ status: "failed", message: "Contact not found" }, { status: 400 });
    for (const key of ["first_name", "last_name", "email", "company", "contact_number"] as const) {
      if (typeof body[key] === "string") contact[key] = body[key] as string;
    }
    contact.name = `${contact.first_name} ${contact.last_name}`.trim();
    // JustCall adds each note sent; it never replaces the list.
    if (Array.isArray(body.notes)) {
      for (const n of body.notes) {
        const note = text((n as { note?: unknown })?.note);
        if (note) contact.notes.push(newNote(s, note));
      }
    }
    return Response.json({ status: "success", data: [contact] }, { headers: rateHeaders() });
  }
  return Response.json({ status: "failed", message: "Method not allowed" }, { status: 405 });
}

type Context = RouteContext<"/api/test/justcall/[...path]">;

export async function GET(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}

export async function POST(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}

export async function PUT(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}

export async function DELETE(request: Request, { params }: Context) {
  return handle(request, (await params).path);
}
