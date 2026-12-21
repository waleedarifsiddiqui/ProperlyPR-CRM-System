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

export function createFakeJustCall({ key, secret }: { key: string; secret: string }) {
  const contacts: FakeContact[] = [];
  const requests: FakeRequest[] = [];
  /** Answers to give instead of the normal ones, by method, in order. */
  const overrides: { method: string; reply: Override }[] = [];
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

    const index = overrides.findIndex((o) => o.method === method);
    if (index !== -1) {
      const [{ reply }] = overrides.splice(index, 1);
      return json(reply.status, reply.body ?? {}, reply.headers);
    }
    if (headers.Authorization !== `${key}:${secret}`) return json(401, { status: "failed", message: "Unauthorized" });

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
    /** The next request with this method gets this answer instead. */
    answerNext(method: "GET" | "POST" | "PUT" | "DELETE", reply: Override) {
      overrides.push({ method, reply });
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
    reset() {
      contacts.length = 0;
      requests.length = 0;
      overrides.length = 0;
      options.newestFirst = false;
      options.notesInLookup = true;
    },
  };
}
