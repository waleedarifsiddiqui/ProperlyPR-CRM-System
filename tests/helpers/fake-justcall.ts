/**
 * A fake of JustCall's v2.1 contacts API as a `fetch` function, for Vitest
 * (unit 2.4). Answers like the live API was seen to: list by
 * `contact_number`, create (returns `data: [contact]`), update by id (400
 * "Contact not found" for an unknown id), 401 without the right key. Records
 * every request so tests can check exactly what the CRM sent, and that
 * nothing was sent for a lead.
 */

export interface FakeContact {
  id: number;
  first_name: string;
  last_name: string;
  contact_number: string;
  email: string;
  company: string;
  notes: string[];
  parent_contact_id: number | null;
}

export interface FakeRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Override = { status: number; body?: unknown; headers?: Record<string, string> };

export function createFakeJustCall({ key, secret }: { key: string; secret: string }) {
  const contacts: FakeContact[] = [];
  const requests: FakeRequest[] = [];
  /** Answers to give instead of the normal ones, by method, in order. */
  const overrides: { method: string; reply: Override }[] = [];
  let nextId = 900;

  const digits = (v: unknown) => (typeof v === "string" ? v.replace(/\D/g, "").slice(-10) : "");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "api.justcall.io") throw new Error(`fake JustCall: unexpected host ${url.hostname}`);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ method, url, headers, body });

    const index = overrides.findIndex((o) => o.method === method);
    if (index !== -1) {
      const [{ reply }] = overrides.splice(index, 1);
      return json(reply.status, reply.body ?? {}, reply.headers);
    }
    if (headers.Authorization !== `${key}:${secret}`) return json(401, { status: "failed", message: "Unauthorized" });
    if (url.pathname !== "/v2.1/contacts") return json(404, { status: "failed", message: "Not found" });

    if (method === "GET") {
      const number = digits(url.searchParams.get("contact_number"));
      const data = contacts.filter((c) => digits(c.contact_number) === number);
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
        notes: str(body!.notes) ? [str(body!.notes)] : [],
        parent_contact_id: null,
      };
      contacts.push(contact);
      return json(200, { status: "success", data: [contact] });
    }
    if (method === "PUT") {
      const contact = contacts.find((c) => c.id === Number(body?.id));
      if (!contact) return json(400, { status: "failed", message: "Contact not found" });
      for (const k of ["first_name", "last_name", "contact_number", "email", "company"] as const) {
        if (typeof body?.[k] === "string") contact[k] = body[k] as string;
      }
      for (const n of Array.isArray(body?.notes) ? body.notes : []) contact.notes.push(str((n as { note?: unknown }).note));
      return json(200, { status: "success", data: [contact] });
    }
    return json(405, { status: "failed", message: "Method not allowed" });
  };

  return {
    fetch: fetchFn as typeof fetch,
    contacts,
    requests,
    /** The next request with this method gets this answer instead. */
    answerNext(method: "GET" | "POST" | "PUT", reply: Override) {
      overrides.push({ method, reply });
    },
    /** A contact already in JustCall (e.g. from an older import). */
    addContact(values: Partial<FakeContact> & { contact_number: string }): FakeContact {
      const contact: FakeContact = {
        id: nextId++,
        first_name: "",
        last_name: "",
        email: "",
        company: "",
        notes: [],
        parent_contact_id: null,
        ...values,
      };
      contacts.push(contact);
      return contact;
    },
    /** Every request whose body or URL mentions these ten digits. */
    requestsAbout(phone: string): FakeRequest[] {
      return requests.filter((r) => JSON.stringify(r.body ?? {}).includes(phone) || r.url.search.includes(phone));
    },
    reset() {
      contacts.length = 0;
      requests.length = 0;
      overrides.length = 0;
    },
  };
}
