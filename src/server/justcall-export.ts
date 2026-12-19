import { eq, inArray } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { leads, organizations, users } from "@/db/schema";
import {
  JUSTCALL_EXPORT_LIMIT,
  type JustCallExportItem,
  type JustCallExportResult,
  type JustCallSkipReason,
} from "@/lib/justcall-export";
import type { LeadSummary } from "@/lib/lead-types";
import { isUuid } from "@/lib/lead-query";
import { statusLabel } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";
import { requireUser, type CurrentUser } from "@/server/auth";
import { DoNotCallError, ForbiddenError, InvalidInputError, NotConfiguredError, NotFoundError, OutreachPausedError } from "./errors";
import {
  JustCallApiError,
  justCallClientFromEnv,
  NOT_CONFIGURED_MESSAGE,
  type JustCallClient,
  type JustCallContact,
  type JustCallContactInput,
} from "./justcall-api";
import { canViewLead } from "./lead-access";
import { applyLeadChangeInTx, publishAppliedChange } from "./leads";
import { displayName } from "./lead-summary";
import { assertOutreachAllowed, outreachBlocks } from "./outreach";

/**
 * Export to JustCall (unit 2.4): sends leads to JustCall as contacts, so reps
 * calling from JustCall's apps see the organization and the person, and the
 * webhook (2.1) matches the calls back by phone.
 *
 * Who: every approved user, for the leads they can see (admins all; reps their
 * own and unassigned), minus do-not-call leads (decisions.md, Permissions).
 * Leads outside the person's view are skipped, never sent, and their names
 * are not returned.
 *
 * Refusals (done rules 2 and 5): every lead goes through the outreach guard
 * (src/server/outreach.ts) on the server, whatever the screen showed. A
 * do-not-call lead, or one paused by an open `dnc_phone` Review item, is never
 * sent; it is listed as skipped with the reason. `outreachBlocks` sorts the
 * selection first; then each lead is sent inside its own transaction that
 * locks the lead row and runs `assertOutreachAllowed` again, so a lead marked
 * do not call a moment before can't slip through, and can't be marked while
 * it is being sent (the mark waits for the lock).
 *
 * Each lead: update the JustCall contact whose id is stored on the lead; if
 * there is none (or JustCall no longer has it), look the number up and update
 * the contact found; otherwise create one. The contact id, when and who are
 * stored on the lead, the timeline gets a `justcall_export` row, and
 * `lead.changed` is published, so open screens show "In JustCall" at once.
 *
 * Bulk: one lead at a time, continuing past a lead JustCall refuses. A bad
 * API key or JustCall's rate limit stops the export (nothing after it could
 * succeed); so does a time budget, so one request never runs for long. Leads
 * not reached are listed as not sent, to export again.
 */

/** How long one export may keep sending before it stops (JustCall's rate limit can slow it). */
export const JUSTCALL_EXPORT_TIME_BUDGET_MS = 120_000;

interface Deps {
  /** For tests: the JustCall client to use instead of one built from the environment. */
  client?: JustCallClient | null;
  /** For tests: milliseconds since the epoch. */
  now?: () => number;
}

interface ExportOptions {
  /** The CRM's public URL (e.g. https://crm.properlypr.com), for the record link in JustCall's notes. */
  baseUrl?: string | null;
}

/** The lead as the contact is built from it. */
export interface ContactSource {
  organizationId: string;
  organizationName: string;
  personName: string | null;
  phone: string;
  workingEmail: string | null;
  emailAllowed: "yes" | "no" | "unknown";
  status: LeadStatus;
  repName: string | null;
}

/**
 * Exactly what the CRM sends to JustCall for a lead (docs/architecture.md,
 * "Export to JustCall"):
 * - first and last name: the CRM's "Person name" (first word, then the rest);
 *   without one, the organization's name as the first name and no last name;
 * - company: the organization's name;
 * - phone: `+1` and the lead's ten digits;
 * - email: the working email, unless "Email allowed?" is No (then empty);
 * - notes: "ProperlyPR CRM · <status> · <rep>" and the record's URL.
 * Nothing else: no EIN, no address, no "Main Office", no pipes.
 */
export function justCallContactFor(lead: ContactSource, baseUrl: string | null): JustCallContactInput {
  const person = tidy(lead.personName);
  const organization = tidy(lead.organizationName);
  let firstName = organization;
  let lastName = "";
  if (person) {
    const space = person.indexOf(" ");
    firstName = space === -1 ? person : person.slice(0, space);
    lastName = space === -1 ? "" : person.slice(space + 1);
  }
  const email = lead.emailAllowed === "no" ? "" : tidy(lead.workingEmail);
  const url = baseUrl ? `${baseUrl.replace(/\/+$/, "")}/organizations/${lead.organizationId}` : null;
  const notes = ["ProperlyPR CRM", statusLabel(lead.status), lead.repName ?? "Unassigned", url].filter(Boolean).join(" · ");
  return { firstName, lastName, phone: `+1${lead.phone}`, email, company: organization, notes };
}

/** One line, single spaces, at most 200 characters. */
function tidy(text: string | null | undefined): string {
  const out = (text ?? "").replace(/\s+/g, " ").trim();
  return out.length > 200 ? out.slice(0, 200).trim() : out;
}

/**
 * Sends one lead's contact: the stored contact first, then a contact found by
 * the number, otherwise a new one. Returns the contact's id and whether it is new.
 */
async function sendContact(
  client: JustCallClient,
  storedId: string | null,
  input: JustCallContactInput,
): Promise<{ id: string; created: boolean }> {
  if (storedId) {
    const updated = await client.updateContact(storedId, input);
    if (updated) return { id: storedId, created: false };
  }
  const found = await client.findContactsByNumber(input.phone);
  const match = pickContact(found, storedId);
  if (match) {
    const updated = await client.updateContact(match.id, input);
    if (updated) return { id: match.id, created: false };
  }
  const created = await client.createContact(input);
  return { id: created.id, created: true };
}

/** The contact to update among those with the number: a main contact (not another's "other number"), oldest first. */
function pickContact(found: JustCallContact[], storedId: string | null): JustCallContact | null {
  const main = found.filter((c) => !c.parentContactId);
  if (!main.length) return null;
  return main.find((c) => c.id === storedId) ?? [...main].sort((a, b) => Number(a.id) - Number(b.id))[0];
}

/**
 * Exports the selected leads to JustCall (see the module comment). At most
 * JUSTCALL_EXPORT_LIMIT per request; the result lists every selected lead.
 */
export async function exportLeadsToJustCall(
  leadIds: string[],
  options: ExportOptions = {},
  deps: Deps = {},
): Promise<JustCallExportResult> {
  const user = await requireUser();
  if (!Array.isArray(leadIds) || leadIds.length === 0) throw new InvalidInputError("Select at least one lead to export.");
  const ids = [...new Set(leadIds.filter((id) => typeof id === "string"))];
  if (ids.length > JUSTCALL_EXPORT_LIMIT) {
    throw new InvalidInputError(
      `You selected ${ids.length} leads. One export to JustCall takes up to ${JUSTCALL_EXPORT_LIMIT}; select fewer and export the rest after.`,
    );
  }
  const client = deps.client === undefined ? justCallClientFromEnv() : deps.client;
  if (!client) throw new NotConfiguredError(NOT_CONFIGURED_MESSAGE);
  const now = deps.now ?? Date.now;
  const started = now();
  const baseUrl = options.baseUrl?.trim() || null;
  const db = await getDb();

  // What the person may see of the selection, and why the CRM won't contact any of it.
  const valid = ids.filter(isUuid);
  const rows = valid.length
    ? await db
        .select({
          id: leads.id,
          organizationName: organizations.name,
          assignedRepId: leads.assignedRepId,
          phone: leads.phone,
          deletedAt: leads.deletedAt,
          orgDeletedAt: organizations.deletedAt,
        })
        .from(leads)
        .innerJoin(organizations, eq(leads.organizationId, organizations.id))
        .where(inArray(leads.id, valid))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const blocks = await outreachBlocks(db, ids);

  const items = new Map<string, JustCallExportItem>();
  const skip = (leadId: string, organizationName: string | null, reason: JustCallSkipReason, message: string | null = null) =>
    items.set(leadId, { leadId, organizationName, outcome: "skipped", reason, message });
  const toSend: { id: string; name: string }[] = [];

  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) {
      skip(id, null, "not_visible");
      continue;
    }
    const block = blocks.get(id);
    if (block === "not_found") skip(id, null, "not_visible");
    else if (block === "do_not_call") skip(id, row.organizationName, "do_not_call");
    else if (block === "dnc_phone_review") skip(id, row.organizationName, "paused");
    else if (!row.phone) skip(id, row.organizationName, "no_phone");
    else toSend.push({ id, name: row.organizationName });
  }

  const exported: LeadSummary[] = [];
  let stopped: string | null = null;
  for (const { id, name } of toSend) {
    if (!stopped && now() - started > JUSTCALL_EXPORT_TIME_BUDGET_MS) {
      stopped = `The export stopped after ${Math.round(JUSTCALL_EXPORT_TIME_BUDGET_MS / 60_000)} minutes (JustCall's rate limit slows large exports). Select the leads not sent and export them again.`;
    }
    if (stopped) {
      skip(id, name, "not_sent", stopped);
      continue;
    }
    try {
      const { lead, created } = await exportOne(db, user, id, client, baseUrl);
      if (lead) exported.push(lead);
      items.set(id, { leadId: id, organizationName: lead?.organizationName ?? name, outcome: created ? "exported" : "updated", reason: null, message: null });
    } catch (error) {
      if (error instanceof OutreachPausedError) skip(id, name, "paused");
      else if (error instanceof DoNotCallError) skip(id, name, "do_not_call");
      else if (error instanceof NotFoundError || error instanceof ForbiddenError) skip(id, null, "not_visible");
      else if (error instanceof NoPhoneError) skip(id, name, "no_phone");
      else if (error instanceof JustCallApiError) {
        skip(id, name, "justcall_error", error.message);
        if (error.stopsBatch) stopped = error.message;
      } else {
        console.error("Export to JustCall failed for a lead", error instanceof Error ? error.message : error);
        skip(id, name, "justcall_error", "Something went wrong on the CRM's side; nothing was saved for this lead.");
      }
    }
  }

  const list = ids.map((id) => items.get(id)!);
  return {
    items: list,
    exported: list.filter((i) => i.outcome === "exported").length,
    updated: list.filter((i) => i.outcome === "updated").length,
    skipped: list.filter((i) => i.outcome === "skipped").length,
    stopped,
    leads: exported,
  };
}

class NoPhoneError extends Error {}

/**
 * One lead, in its own transaction: lock the lead, check the person and the
 * outreach guard under the lock, send it to JustCall, store the contact id and
 * a timeline row. Publishes `lead.changed` after the commit. If JustCall
 * fails, the transaction rolls back and nothing is stored.
 */
async function exportOne(
  db: Database,
  user: CurrentUser,
  leadId: string,
  client: JustCallClient,
  baseUrl: string | null,
): Promise<{ lead: LeadSummary | null; created: boolean }> {
  // Wait out JustCall's per-minute limit before locking the lead, so other
  // writes to it (the webhook's disposition, an edit) aren't held up by it.
  await client.ready();
  const { outcome, created } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        organizationId: leads.organizationId,
        organizationName: organizations.name,
        personName: leads.personName,
        phone: leads.phone,
        workingEmail: leads.workingEmail,
        emailAllowed: leads.emailAllowed,
        status: leads.status,
        assignedRepId: leads.assignedRepId,
        justcallContactId: leads.justcallContactId,
        deletedAt: leads.deletedAt,
        orgDeletedAt: organizations.deletedAt,
        repName: users.name,
        repEmail: users.email,
      })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .leftJoin(users, eq(leads.assignedRepId, users.id))
      .where(eq(leads.id, leadId))
      .for("update", { of: leads })
      .limit(1);
    if (!row || row.deletedAt || row.orgDeletedAt || !canViewLead(user, row.assignedRepId)) throw new NotFoundError();
    // The guard (done rules 2 and 5), under the lead's lock: do not call, or paused.
    await assertOutreachAllowed(tx, leadId);
    if (!row.phone) throw new NoPhoneError();

    const contact = justCallContactFor(
      {
        ...row,
        phone: row.phone,
        repName: row.repEmail ? displayName({ name: row.repName, email: row.repEmail }) : null,
      },
      baseUrl,
    );
    const sent = await sendContact(client, row.justcallContactId, contact);
    const exportedAt = new Date();
    const outcome = await applyLeadChangeInTx(tx, user, leadId, (lead) => ({
      set: { justcallContactId: sent.id, justcallExportedAt: exportedAt, justcallExportedById: user.id },
      history: {
        kind: "justcall_export",
        fromStatus: lead.status,
        toStatus: lead.status,
        source: "manual",
        note: sent.created
          ? `Added to JustCall as a new contact (JustCall contact ${sent.id}).`
          : `Updated its JustCall contact (JustCall contact ${sent.id}).`,
      },
    }));
    return { outcome, created: sent.created };
  });
  // Committed: the lead is in JustCall and the CRM has recorded it, whatever
  // happens next. If the summary can't be read back (moved to Trash a moment
  // later, say), it is still counted as exported; open screens catch up on
  // their next refresh.
  try {
    const written = await publishAppliedChange(db, user, leadId, outcome);
    return { lead: written.lead, created };
  } catch (error) {
    console.error("Export to JustCall: saved, but the change wasn't published", error instanceof Error ? error.message : error);
    return { lead: null, created };
  }
}
