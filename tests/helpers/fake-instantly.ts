import { randomUUID } from "node:crypto";
import type {
  InstantlyCampaign,
  InstantlyClient,
  InstantlyEmail,
  InstantlyLead,
  InstantlyLeadInput,
  InstantlyWebhookInfo,
} from "@/server/instantly-api";
import { InstantlyApiError } from "@/server/instantly-api";

/**
 * An in-memory Instantly for unit tests (unit 2.7): the `InstantlyClient`
 * interface over arrays, recording every call. `failNext(n)` makes the next n
 * calls throw a transient error, as a network failure would.
 *
 * Unit 2.8 adds campaigns (`addCampaign`, `listCampaigns`) and adding a lead
 * to one (`addLeadToCampaign`), which answers as `POST /leads/add` does: a
 * lead with the same address already in that campaign is "already", an
 * address on `blocklist` is "blocklisted", one without an "@" is
 * "invalid_email", otherwise the lead is created. `failNextWith(error)`
 * makes the next call throw that error (a refused key, the rate limit).
 * `ready()` is not a request and isn't recorded.
 *
 * Unit 2.9 adds emails (`addEmail`, `listEmails`, `getEmail`) and replying
 * (`replyToEmail`, which records the call and adds the sent email, ue_type 3,
 * in the same thread, from the mailbox to the replied email's sender).
 * `replyAnswer` overrides what the next reply answers with (an id of null,
 * say). `listEmails` filters on the lead address and campaign as Instantly's
 * `lead` and `campaign_id` do.
 */
export interface FakeInstantly extends InstantlyClient {
  webhooks: (InstantlyWebhookInfo & { headers: Record<string, string> })[];
  leads: (InstantlyLead & { input?: InstantlyLeadInput })[];
  campaigns: InstantlyCampaign[];
  emails: InstantlyEmail[];
  /** What the next replies answer with instead of the new email's id (null: Instantly gave none). */
  replyAnswer: { id: string | null } | null;
  addEmail(email: Partial<InstantlyEmail> & { campaignId: string | null; lead: string }): InstantlyEmail;
  blocklist: Set<string>;
  calls: { method: string; args: unknown[] }[];
  failNext(count: number): void;
  /** The next call (of `method`, if given) throws `error`. */
  failNextWith(error: InstantlyApiError, method?: string): void;
  addLead(email: string, campaignId: string | null, listId?: string | null): InstantlyLead;
  addCampaign(name: string, status?: number): InstantlyCampaign;
  /** The recorded calls whose arguments mention `text` (an address, say), any case. */
  callsAbout(text: string): { method: string; args: unknown[] }[];
}

export function createFakeInstantly(): FakeInstantly {
  let failures = 0;
  const failWith: { error: InstantlyApiError; method?: string }[] = [];
  const fake: FakeInstantly = {
    webhooks: [],
    leads: [],
    campaigns: [],
    emails: [],
    replyAnswer: null,
    blocklist: new Set(),
    calls: [],
    addEmail(input) {
      const email: InstantlyEmail = {
        id: randomUUID(),
        threadId: null,
        eaccount: null,
        fromEmail: null,
        toEmails: null,
        subject: null,
        text: null,
        html: null,
        bodyPartial: false,
        ueType: 2,
        isAutoReply: false,
        step: null,
        at: new Date().toISOString(),
        ...input,
      };
      fake.emails.push(email);
      return email;
    },
    async listEmails(input) {
      record("listEmails", input);
      const lead = input.lead.toLowerCase();
      return fake.emails
        .filter((e) => e.lead?.toLowerCase() === lead && (!input.campaignId || e.campaignId === input.campaignId))
        .map((e) => ({ ...e }));
    },
    async getEmail(id) {
      record("getEmail", id);
      const email = fake.emails.find((e) => e.id === id);
      return email ? { ...email, bodyPartial: false } : null;
    },
    async replyToEmail(input) {
      record("replyToEmail", input);
      const original = fake.emails.find((e) => e.id === input.replyToUuid);
      if (!original) throw new InstantlyApiError("rejected", "Instantly refused it (HTTP 404): Email not found", 404);
      const sent = fake.addEmail({
        campaignId: original.campaignId,
        lead: original.lead ?? original.fromEmail ?? "",
        threadId: original.threadId ?? original.id,
        eaccount: input.eaccount,
        fromEmail: input.eaccount,
        toEmails: original.fromEmail,
        subject: input.subject,
        text: input.text,
        html: input.html,
        ueType: 3,
      });
      if (fake.replyAnswer) return { id: fake.replyAnswer.id, threadId: sent.threadId, at: sent.at };
      return { id: sent.id, threadId: sent.threadId, at: sent.at };
    },
    failNext(count) {
      failures = count;
    },
    failNextWith(error, method) {
      failWith.push({ error, method });
    },
    addLead(email, campaignId, listId = null) {
      const lead = { id: randomUUID(), email, campaignId, listId };
      fake.leads.push(lead);
      return lead;
    },
    addCampaign(name, status = 1) {
      const campaign = { id: randomUUID(), name, status };
      fake.campaigns.push(campaign);
      return campaign;
    },
    callsAbout(text) {
      const needle = text.toLowerCase();
      return fake.calls.filter((c) => JSON.stringify(c.args).toLowerCase().includes(needle));
    },
    async listWebhooks() {
      record("listWebhooks");
      return fake.webhooks.map(({ headers: _h, ...w }) => {
        void _h;
        return w;
      });
    },
    async createWebhook(input) {
      record("createWebhook", { ...input, headers: Object.keys(input.headers) });
      const hook = {
        id: randomUUID(),
        name: input.name,
        targetUrl: input.targetUrl,
        eventType: input.eventType,
        status: 1,
        disableReason: null,
        createdAt: new Date().toISOString(),
        headers: input.headers,
      };
      fake.webhooks.push(hook);
      const { headers: _h, ...shown } = hook;
      void _h;
      return shown;
    },
    async deleteWebhook(id) {
      record("deleteWebhook", id);
      const index = fake.webhooks.findIndex((w) => w.id === id);
      if (index < 0) return false;
      fake.webhooks.splice(index, 1);
      return true;
    },
    async listEventTypes() {
      record("listEventTypes");
      return [{ id: "reply_received", label: "Reply received", type: "standard" }];
    },
    async findLeadsByEmail(email) {
      record("findLeadsByEmail", email);
      return fake.leads
        .filter((l) => l.email?.toLowerCase() === email.toLowerCase())
        .map(({ input: _i, ...l }) => {
          void _i;
          return l;
        });
    },
    async deleteLead(id) {
      record("deleteLead", id);
      const index = fake.leads.findIndex((l) => l.id === id);
      if (index < 0) return false;
      fake.leads.splice(index, 1);
      return true;
    },
    async listCampaigns() {
      record("listCampaigns");
      return fake.campaigns.map((c) => ({ ...c }));
    },
    async addLeadToCampaign(input) {
      record("addLeadToCampaign", input);
      const email = input.lead.email.trim().toLowerCase();
      if (!fake.campaigns.some((c) => c.id === input.campaignId)) {
        throw new InstantlyApiError("rejected", "Instantly refused it (HTTP 404): Campaign not found", 404);
      }
      if (!email.includes("@")) return { outcome: "invalid_email" };
      if (fake.blocklist.has(email)) return { outcome: "blocklisted" };
      if (fake.leads.some((l) => l.email?.toLowerCase() === email && l.campaignId === input.campaignId)) {
        return { outcome: "already" };
      }
      const lead = { id: randomUUID(), email: input.lead.email, campaignId: input.campaignId, listId: null, input: input.lead };
      fake.leads.push(lead);
      return { outcome: "added", id: lead.id };
    },
    async ready() {},
  };
  function record(method: string, ...args: unknown[]) {
    fake.calls.push({ method, args });
    const index = failWith.findIndex((f) => !f.method || f.method === method);
    if (index >= 0) throw failWith.splice(index, 1)[0].error;
    if (failures > 0) {
      failures--;
      throw new InstantlyApiError("network", "Couldn't reach Instantly. Check the server's connection and try again.");
    }
  }
  return fake;
}
