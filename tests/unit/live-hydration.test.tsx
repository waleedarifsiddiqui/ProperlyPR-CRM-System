import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ClientEvent, LeadSummary } from "@/lib/lead-types";
import {
  LeadStore,
  LeadStoreProvider,
  useConnection,
  useFlashKey,
  useLeadHidden,
  useLeadTrashed,
  useLiveLeads,
} from "@/components/workspace/live";

/**
 * The live store and hydration (unit 1.8).
 *
 * Today and the board hydrate in their own Suspense boundaries, often after
 * the shell's live stream has already put a teammate's change in the store.
 * The first render of a boundary must still match the server's HTML, so while
 * React hydrates, the live hooks must read the store as the server saw it:
 * empty. React renders with useSyncExternalStore's server snapshot both on the
 * server and while hydrating, so rendering to a string here shows exactly what
 * the hooks give a hydrating component.
 */

function lead(overrides: Partial<LeadSummary> = {}): LeadSummary {
  return {
    id: "lead-1",
    organizationId: "org-1",
    organizationName: "Harbor Food Pantry",
    industry: null,
    mailingAddress: null,
    website: null,
    personName: null,
    contactRole: null,
    phone: null,
    workingEmail: null,
    publishedEmailCandidate: null,
    emailAllowed: "unknown",
    workTab: null,
    status: "new",
    nextStep: null,
    dueDate: null,
    agreedTime: null,
    doNotCall: false,
    doNotEmail: false,
    doNotEmailReason: null,
    doNotEmailAt: null,
    outreachBlock: null,
    justcallExportedAt: null,
    assignedRepId: null,
    assignedRepName: null,
    importBatchId: null,
    version: 1,
    updatedAt: "2026-12-19T15:00:00.000Z",
    ...overrides,
  };
}

function changed(next: LeadSummary, id = "event-1"): ClientEvent {
  return {
    type: "lead.changed",
    id,
    lead: next,
    change: {
      id: `change-${id}`,
      leadId: next.id,
      organizationName: next.organizationName,
      kind: "status_change",
      fromStatus: "new",
      toStatus: next.status,
      note: null,
      actorName: "Sehar",
      at: "2026-12-19T15:05:00.000Z",
    },
  };
}

function Probe({ leads, include }: { leads: LeadSummary[]; include?: (l: LeadSummary) => boolean }) {
  const live = useLiveLeads(leads, include);
  const connection = useConnection();
  return (
    <div>
      <p data-connection={connection.state} data-last-remote={connection.lastRemoteAt ?? "none"} />
      <ul>
        {live.map((l) => (
          <Row key={l.id} lead={l} />
        ))}
      </ul>
    </div>
  );
}

function Row({ lead: l }: { lead: LeadSummary }) {
  const flash = useFlashKey(l.id);
  const hidden = useLeadHidden(l.id);
  const trashed = useLeadTrashed(l.id);
  return <li data-flash={flash ?? "none"} data-hidden={String(hidden)} data-trashed={String(trashed)}>{`${l.organizationName}: ${l.status}`}</li>;
}

function render(store: LeadStore, leads: LeadSummary[], include?: (l: LeadSummary) => boolean) {
  return renderToString(
    <LeadStoreProvider store={store}>
      <Probe leads={leads} include={include} />
    </LeadStoreProvider>,
  );
}

describe("live hooks while a page hydrates", () => {
  it("render the server's leads, not a newer copy a teammate's event already put in the store", () => {
    const store = new LeadStore();
    store.setConnection("live");
    expect(store.receive(changed(lead({ status: "interested", version: 2 })))).toBe(true);

    const html = render(store, [lead()]);
    expect(html).toContain("Harbor Food Pantry: new");
    expect(html).not.toContain("interested");
    // No flash and the connection as the server rendered it.
    expect(html).toContain('data-flash="none"');
    expect(html).toContain('data-connection="connecting"');
    expect(html).toContain('data-last-remote="none"');
  });

  it("keep a lead the store was told to hide, and say it is neither hidden nor trashed", () => {
    const store = new LeadStore();
    store.receive({ type: "lead.hidden", id: "event-2", leadId: "lead-1", reason: "trashed" });

    const html = render(store, [lead()]);
    expect(html).toContain("Harbor Food Pantry: new");
    expect(html).toContain('data-hidden="false"');
    expect(html).toContain('data-trashed="false"');
  });

  it("add no leads the server list didn't have", () => {
    const store = new LeadStore();
    store.applyLocal(lead({ id: "lead-2", organizationName: "Riverside Shelter", version: 3 }));

    const html = render(store, [lead()], () => true);
    expect(html).toContain("Harbor Food Pantry");
    expect(html).not.toContain("Riverside Shelter");
  });

  it("render the same as an empty store, so the HTML always matches the server's", () => {
    const busy = new LeadStore();
    busy.setConnection("live");
    busy.receive(changed(lead({ status: "voicemail", version: 5 }), "event-3"));
    busy.receive({ type: "lead.hidden", id: "event-4", leadId: "lead-1" });
    busy.applyLocal(lead({ id: "lead-9", organizationName: "Elm Street Arts", version: 2 }));

    expect(render(busy, [lead()], () => true)).toBe(render(new LeadStore(), [lead()], () => true));
  });
});
