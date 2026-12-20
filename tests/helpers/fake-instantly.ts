import { randomUUID } from "node:crypto";
import type { InstantlyClient, InstantlyLead, InstantlyWebhookInfo } from "@/server/instantly-api";
import { InstantlyApiError } from "@/server/instantly-api";

/**
 * An in-memory Instantly for unit tests (unit 2.7): the `InstantlyClient`
 * interface over arrays, recording every call. `failNext(n)` makes the next n
 * calls throw a transient error, as a network failure would.
 */
export interface FakeInstantly extends InstantlyClient {
  webhooks: (InstantlyWebhookInfo & { headers: Record<string, string> })[];
  leads: InstantlyLead[];
  calls: { method: string; args: unknown[] }[];
  failNext(count: number): void;
  addLead(email: string, campaignId: string | null, listId?: string | null): InstantlyLead;
}

export function createFakeInstantly(): FakeInstantly {
  let failures = 0;
  const fake: FakeInstantly = {
    webhooks: [],
    leads: [],
    calls: [],
    failNext(count) {
      failures = count;
    },
    addLead(email, campaignId, listId = null) {
      const lead = { id: randomUUID(), email, campaignId, listId };
      fake.leads.push(lead);
      return lead;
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
      return fake.leads.filter((l) => l.email?.toLowerCase() === email.toLowerCase());
    },
    async deleteLead(id) {
      record("deleteLead", id);
      const index = fake.leads.findIndex((l) => l.id === id);
      if (index < 0) return false;
      fake.leads.splice(index, 1);
      return true;
    },
  };
  function record(method: string, ...args: unknown[]) {
    fake.calls.push({ method, args });
    if (failures > 0) {
      failures--;
      throw new InstantlyApiError("network", "Couldn't reach Instantly. Check the server's connection and try again.");
    }
  }
  return fake;
}
