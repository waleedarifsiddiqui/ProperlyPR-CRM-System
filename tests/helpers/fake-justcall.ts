/**
 * A fake of JustCall's v2.1 contacts API as a `fetch` function, for Vitest
 * (unit 2.4). Answers like the live API was seen to: list by
 * `contact_number`, get by id, create (returns `data: [contact]`), update by
 * id (400 "Contact not found" for an unknown id), 401 without the right key.
 * Records every request so tests can check exactly what the CRM sent, and
 * that nothing was sent for a lead.
 *
 * Notes (unit 2.4c) work as on the live API: a create's `notes` string is the
 * first note, and every `notes: [{ note }]` an update sends is added to the
 * list (never replacing it). Each note has an id and a `created_at`
 * ("yyyy-mm-dd hh:mm:ss", one second apart). `options.newestFirst` lists them
 * newest first (JustCall doesn't document the order), and
 * `options.notesInLookup = false` leaves them out of the lookup by number
 * (`"empty"`: an empty list there).
 */

export interface FakeNote {
  id: number;
  note: string;
  created_at: string;
}

export interface FakeContact {
  id: number;
  first_name: string;
  last_name: string;
  contact_number: string;
  email: string;
  company: string;
  notes: FakeNote[];
  parent_contact_id: number | null;
}

export interface FakeRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Override = { status: number; body?: unknown; headers?: Record<string, string> };

/**
 * Unit 2.16: a Sales Dialer campaign in the fake, in the shape seen on the
 * live API (2026-12-30): `assigned_to_id.team_members[{ id, name, email }]`,
 * status "Remaining" (active) or "Completed".
 */
export interface FakeDialerCampaign {
  id: number;
  name: string;
  status: "Remaining" | "Completed";
  agents: { name: string; email: string }[];
  /** The Sales Dialer contacts in it, by id. */
  contactIds: number[];
}

export interface FakeDialerContact {
  id: number;
  name: string;
  phone_number: string;
  email: string;
  /** Unit 2.17: a "Company" custom field, when given (JustCall's reference has no company field). */
  company?: string;
  /** Unit 2.17: Sales Dialer's status ("Active" when not given; "DNCA" is its do-not-call list). */
  status?: string;
}

export function createFakeJustCall({ key, secret }: { key: string; secret: string }) {
  const contacts: FakeContact[] = [];
  const requests: FakeRequest[] = [];
  const dialerCampaigns: FakeDialerCampaign[] = [];
  const dialerContacts: FakeDialerContact[] = [];
  /** Answers to give instead of the normal ones, by method (and path, when given), in order. */
  const overrides: { method: string; path: string | null; reply: Override }[] = [];
  const options: { newestFirst: boolean; notesInLookup: boolean | "empty" } = { newestFirst: false, notesInLookup: true };
  let nextId = 900;
  let noteSeconds = 0;

  const digits = (v: unknown) => (typeof v === "string" ? v.replace(/\D/g, "").slice(-10) : "");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  function newNote(text: string): FakeNote {
    const at = new Date(Date.UTC(2026, 11, 20, 10, 0, 0) + noteSeconds++ * 1000);
    return { id: nextId++, note: text, created_at: at.toISOString().slice(0, 19).replace("T", " ") };
  }

  /** The contact as JustCall answers with it. */
  function view(contact: FakeContact, withNotes = true) {
    const { notes, ...rest } = contact;
    if (!withNotes) return rest;
    return { ...rest, notes: options.newestFirst ? [...notes].reverse() : [...notes] };
  }

  const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "api.justcall.io") throw new Error(`fake JustCall: unexpected host ${url.hostname}`);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ method, url, headers, body });

    const index = overrides.findIndex((o) => o.method === method && (o.path === null || o.path === url.pathname));
    if (index !== -1) {
      const [{ reply }] = overrides.splice(index, 1);
      return json(reply.status, reply.body ?? {}, reply.headers);
    }
    if (headers.Authorization !== `${key}:${secret}`) return json(401, { status: "failed", message: "Unauthorized" });

    // Unit 2.16: Sales Dialer campaigns.
    if (url.pathname === "/v2.1/sales_dialer/campaigns" && method === "GET") {
      const status = url.searchParams.get("status") ?? "";
      const number = url.searchParams.get("contact_number");
      let list = dialerCampaigns.filter((c) => (status === "active" ? c.status === "Remaining" : true));
      if (number !== null) {
        const contact = /^\+?1\d{10}$/.test(number) ? dialerContacts.find((c) => digits(c.phone_number) === digits(number)) : undefined;
        if (!contact) return json(400, { status: "failed", error: "The entered contact_number is not present in the account." });
        list = list.filter((c) => c.contactIds.includes(contact.id));
      }
      const page = Number(url.searchParams.get("page") ?? "0") || 0;
      const perPage = Math.min(50, Number(url.searchParams.get("per_page") ?? "10") || 10);
      const data = list.slice(page * perPage, (page + 1) * perPage).map((c) => ({
        id: c.id,
        name: c.name,
        type: "PowerDial",
        status: c.status,
        assigned_to_id: { team_members: c.agents.map((a, i) => ({ id: 40000 + i, name: a.name, email: a.email })) },
      }));
      const more = (page + 1) * perPage < list.length;
      return json(200, {
        status: "success",
        count: data.length,
        total_count: list.length,
        current_page: page,
        per_page: perPage,
        next_page_link: more ? `https://api.justcall.io/v2.1/sales_dialer/campaigns?page=${page + 1}` : "",
        prev_page_link: "",
        data,
      });
    }
    // Unit 2.17: a campaign's contacts, in the shape of JustCall's reference
    // (sales_dialer_campaign_contacts_list_v21) and the live read of 2026-12-30.
    if (url.pathname === "/v2.1/sales_dialer/campaigns/contacts" && method === "GET") {
      const campaign = dialerCampaigns.find((c) => c.id === Number(url.searchParams.get("campaign_id")));
      if (!campaign) return json(404, { status: "failed", message: "Campaign not found" });
      const page = Number(url.searchParams.get("page") ?? "0") || 0;
      const perPage = Math.min(100, Number(url.searchParams.get("per_page") ?? "10") || 10);
      const ordered = campaign.contactIds.map((id) => dialerContacts.find((c) => c.id === id)!).filter(Boolean);
      if (url.searchParams.get("order") !== "asc") ordered.reverse();
      const data = ordered.slice(page * perPage, (page + 1) * perPage).map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        phone_number: c.phone_number,
        status: c.status ?? "Active",
        progress_status: "Undialed",
        added_to_campaign_at: "2026-12-30 10:00:00",
        custom_fields: c.company ? [{ key: 1, label: "Company", type: "text", value: c.company }] : [],
      }));
      const more = (page + 1) * perPage < ordered.length;
      return json(200, {
        status: "success",
        count: data.length,
        total_count: ordered.length,
        current_page: page,
        per_page: perPage,
        next_page_link: more ? `https://api.justcall.io/v2.1/sales_dialer/campaigns/contacts?page=${page + 1}` : "",
        prev_page_link: "",
        data,
      });
    }
    // Unit 3.24: create a campaign (`name` and `country_code` required), assigned to nobody.
    if (url.pathname === "/v2.1/sales_dialer/campaigns" && method === "POST") {
      const name = str(body?.name).trim();
      if (!name) return json(400, { status: "failed", message: "The name field is required." });
      if (!str(body?.country_code).trim()) return json(400, { status: "failed", message: "The country code field is required." });
      const campaign: FakeDialerCampaign = { id: nextId++, name, status: "Remaining", agents: [], contactIds: [] };
      dialerCampaigns.push(campaign);
      return json(200, {
        status: "success",
        data: { id: campaign.id, name, type: str(body?.type) || "Autodial", status: campaign.status, assigned_to_id: { team_members: [] } },
      });
    }
    if (url.pathname === "/v2.1/sales_dialer/campaigns/contact" && method === "POST") {
      const campaign = dialerCampaigns.find((c) => c.id === Number(body?.campaign_id));
      if (!campaign) return json(404, { status: "failed", message: "Campaign not found" });
      const phone = str(body?.phone_number);
      let contact = dialerContacts.find((c) => digits(c.phone_number) === digits(phone));
      if (!contact) {
        contact = { id: nextId++, name: "", phone_number: `+1${digits(phone)}`, email: "" };
        dialerContacts.push(contact);
      }
      if (str(body?.name)) contact.name = str(body?.name);
      if (str(body?.email)) contact.email = str(body?.email);
      if (!campaign.contactIds.includes(contact.id)) campaign.contactIds.push(contact.id);
      return json(200, { status: "success", data: { ...contact, status: "Active" } });
    }
    if (url.pathname === "/v2.1/sales_dialer/campaigns/contact" && method === "DELETE") {
      const campaign = dialerCampaigns.find((c) => c.id === Number(url.searchParams.get("campaign_id")));
      if (!campaign) return json(404, { status: "failed", message: "Campaign not found" });
      const byId = url.searchParams.get("contact_id");
      const byPhone = url.searchParams.get("phone_number");
      const contact = byId
        ? dialerContacts.find((c) => c.id === Number(byId))
        : byPhone
          ? dialerContacts.find((c) => digits(c.phone_number) === digits(byPhone))
          : undefined;
      if (!contact || !campaign.contactIds.includes(contact.id)) return json(404, { status: "failed", message: "Contact not found in the campaign" });
      campaign.contactIds = campaign.contactIds.filter((id) => id !== contact.id);
      return json(200, { status: "success" });
    }

    const byId = /^\/v2\.1\/contacts\/(\d+)$/.exec(url.pathname);
    if (byId && method === "GET") {
      const contact = contacts.find((c) => c.id === Number(byId[1]));
      if (!contact) return json(400, { status: "failed", message: "Contact not found" });
      return json(200, { status: "success", data: [view(contact)] });
    }
    if (url.pathname !== "/v2.1/contacts") return json(404, { status: "failed", message: "Not found" });

    if (method === "GET") {
      const number = digits(url.searchParams.get("contact_number"));
      const data = contacts
        .filter((c) => digits(c.contact_number) === number)
        .map((c) => (options.notesInLookup === "empty" ? { ...view(c, false), notes: [] } : view(c, options.notesInLookup)));
      return json(200, { status: "success", count: data.length, data });
    }
    if (method === "POST") {
      if (!str(body?.first_name) || !str(body?.contact_number)) return json(400, { status: "failed", message: "first_name is required" });
      const contact: FakeContact = {
        id: nextId++,
        first_name: str(body!.first_name),
        last_name: str(body!.last_name),
        contact_number: str(body!.contact_number),
        email: str(body!.email),
        company: str(body!.company),
        notes: str(body!.notes) ? [newNote(str(body!.notes))] : [],
        parent_contact_id: null,
      };
      contacts.push(contact);
      return json(200, { status: "success", data: [view(contact)] });
    }
    if (method === "PUT") {
      const contact = contacts.find((c) => c.id === Number(body?.id));
      if (!contact) return json(400, { status: "failed", message: "Contact not found" });
      for (const k of ["first_name", "last_name", "contact_number", "email", "company"] as const) {
        if (typeof body?.[k] === "string") contact[k] = body[k] as string;
      }
      // JustCall adds each note sent; it never replaces the list.
      for (const n of Array.isArray(body?.notes) ? body.notes : []) contact.notes.push(newNote(str((n as { note?: unknown }).note)));
      return json(200, { status: "success", data: [view(contact)] });
    }
    if (method === "DELETE") {
      // Unit 2.12: `DELETE /v2.1/contacts?id=` (no body), as JustCall documents it.
      const index = contacts.findIndex((c) => c.id === Number(url.searchParams.get("id")));
      if (index === -1) return json(404, { status: "failed", message: "Contact not found" });
      contacts.splice(index, 1);
      return json(200, { status: "success" });
    }
    return json(405, { status: "failed", message: "Method not allowed" });
  };

  return {
    fetch: fetchFn as typeof fetch,
    contacts,
    requests,
    options,
    /** The next request with this method (and, when given, this path, e.g. "/v2.1/sales_dialer/campaigns/contact") gets this answer instead. */
    answerNext(method: "GET" | "POST" | "PUT" | "DELETE", reply: Override, path: string | null = null) {
      overrides.push({ method, path, reply });
    },
    /** A contact already in JustCall (e.g. from an older import); `notes` as text, oldest first. */
    addContact(values: Partial<Omit<FakeContact, "notes">> & { contact_number: string; notes?: string[] }): FakeContact {
      const { notes, ...rest } = values;
      const contact: FakeContact = {
        id: nextId++,
        first_name: "",
        last_name: "",
        email: "",
        company: "",
        parent_contact_id: null,
        ...rest,
        notes: (notes ?? []).map(newNote),
      };
      contacts.push(contact);
      return contact;
    },
    /** The texts of a contact's notes, oldest first. */
    notesOf(id: number | string): string[] {
      return contacts.find((c) => c.id === Number(id))?.notes.map((n) => n.note) ?? [];
    },
    /** Every request whose body or URL mentions these ten digits. */
    requestsAbout(phone: string): FakeRequest[] {
      return requests.filter((r) => JSON.stringify(r.body ?? {}).includes(phone) || r.url.search.includes(phone));
    },
    dialerCampaigns,
    dialerContacts,
    /** Unit 2.16: a Sales Dialer campaign assigned to these agents' emails. */
    addDialerCampaign(values: { name: string; agentEmails?: string[]; status?: "Remaining" | "Completed" }): FakeDialerCampaign {
      const campaign: FakeDialerCampaign = {
        id: nextId++,
        name: values.name,
        status: values.status ?? "Remaining",
        agents: (values.agentEmails ?? []).map((email) => ({ name: email.split("@")[0], email })),
        contactIds: [],
      };
      dialerCampaigns.push(campaign);
      return campaign;
    },
    /** Unit 2.16: puts a number (ten digits) in a campaign, as if added in JustCall by hand. */
    putInDialerCampaign(campaignId: number, phone: string): FakeDialerContact {
      let contact = dialerContacts.find((c) => digits(c.phone_number) === digits(phone));
      if (!contact) {
        contact = { id: nextId++, name: "By hand", phone_number: `+1${digits(phone)}`, email: "" };
        dialerContacts.push(contact);
      }
      const campaign = dialerCampaigns.find((c) => c.id === campaignId)!;
      if (!campaign.contactIds.includes(contact.id)) campaign.contactIds.push(contact.id);
      return contact;
    },
    /**
     * Unit 2.17: a contact loaded into a campaign in JustCall directly, with
     * its name, email, company (a custom field) and status. A number Sales
     * Dialer has already is the same contact (one per number), updated.
     */
    addDialerContact(
      campaignId: number,
      values: { phone: string; name?: string; email?: string; company?: string; status?: string },
    ): FakeDialerContact {
      let contact = dialerContacts.find((c) => digits(c.phone_number) === digits(values.phone));
      if (!contact) {
        contact = { id: nextId++, name: "", phone_number: values.phone.startsWith("+") ? values.phone : `+1${digits(values.phone)}`, email: "" };
        dialerContacts.push(contact);
      }
      if (values.name !== undefined) contact.name = values.name;
      if (values.email !== undefined) contact.email = values.email;
      if (values.company !== undefined) contact.company = values.company;
      if (values.status !== undefined) contact.status = values.status;
      const campaign = dialerCampaigns.find((c) => c.id === campaignId)!;
      if (!campaign.contactIds.includes(contact.id)) campaign.contactIds.push(contact.id);
      return contact;
    },
    /** Unit 2.16: the numbers in a campaign (`+1…`). */
    dialerPhones(campaignId: number): string[] {
      const campaign = dialerCampaigns.find((c) => c.id === campaignId);
      return (campaign?.contactIds ?? []).map((id) => dialerContacts.find((c) => c.id === id)?.phone_number ?? "");
    },
    reset() {
      contacts.length = 0;
      requests.length = 0;
      overrides.length = 0;
      dialerCampaigns.length = 0;
      dialerContacts.length = 0;
      options.newestFirst = false;
      options.notesInLookup = true;
    },
  };
}
