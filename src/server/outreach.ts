import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { leadContacts, leadStatusHistory, leads, organizations, reviewItems } from "@/db/schema";
import { DOCK_REFUSALS } from "@/lib/dock";
import { isUuid } from "@/lib/lead-query";
import { DNC_PROPAGATION_SOURCE, outreachBlock, type DncPropagationCause, type OutreachBlock } from "@/lib/outreach";
import { AddressUnsubscribedError, DoNotCallError, DoNotEmailError, ForbiddenError, NotFoundError, OutreachPausedError } from "./errors";
import { audit } from "./audit";
import { auditActorFromHistory } from "./audit-lead";
import type { Tx } from "./leads";
import { insertReviewItemsInTx, labelActor, personActor } from "./notifications";
import { queueOutreachRemovalsInTx } from "./outreach-removal-queue";
import { sharedPhoneReview } from "./record-checks";
import { leadHasEmail, leadHasPhone, leadHasPhoneIn } from "./contact-store";

/**
 * The one server-side guard for outreach (unit 2.3c; done rules 2 and 5).
 *
 * Anything that calls, texts, emails or exports a lead to JustCall must call
 * `assertOutreachAllowed(reader, leadId)` first, on the server, whatever the
 * screen showed. It refuses:
 *  - a do-not-call lead (`leads.doNotCall`), with DoNotCallError;
 *  - a lead with an open `dnc_phone` Review item (its phone is also a
 *    do-not-call lead's number; user decision 2026-12-19, "Prevent outreach
 *    until the issue has been resolved"), with OutreachPausedError, which is a
 *    kind of DoNotCallError.
 * Only resolving the item (Review's "Mark resolved") lifts the second; marking
 * the lead do not call resolves it too, and then the first applies.
 *
 * The item comes when a lead's phone is set to a do-not-call lead's number
 * (hand-add, import, phone edit; unit 2.3c), when another lead with the
 * same number is marked do not call (`pauseLeadsSharingPhone`, unit 2.4b), or
 * when a lead that is already do not call is given this lead's number (the
 * same function, unit 2.4d).
 *
 * The lead summary carries the same answer as `outreachBlock` (read with one
 * `exists` in src/server/lead-summary.ts) so screens can hide the Call and
 * Email links and say why, but that is for people; this is the check.
 *
 * Nothing in the CRM contacts anyone yet (2.4 Export to JustCall, 2.6
 * click-to-call and phase 4 email/SMS will); this is the function they call.
 */

type Reader = Database | Tx;

/** The reason of the Review item that pauses outreach. */
export const DNC_PHONE_REASON = "dnc_phone" as const;

/** An open `dnc_phone` item on the row's lead, as SQL (true/false). */
function openDncPhoneItem(leadId: typeof leads.id) {
  return sql<boolean>`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leadId} and ${reviewItems.reason} = ${DNC_PHONE_REASON} and ${reviewItems.resolvedAt} is null)`;
}

/**
 * Why the CRM won't contact these leads, by id; leads that may be contacted
 * are left out. For lists (Export to JustCall in 2.4): one query for all.
 * Leads that don't exist or are in Trash are reported as not found.
 */
export async function outreachBlocks(
  reader: Reader,
  leadIds: string[],
): Promise<Map<string, OutreachBlock | "not_found">> {
  const ids = [...new Set(leadIds.filter(isUuid))];
  const out = new Map<string, OutreachBlock | "not_found">();
  for (const id of leadIds) if (!isUuid(id)) out.set(id, "not_found");
  if (!ids.length) return out;
  const rows = await reader
    .select({
      id: leads.id,
      doNotCall: leads.doNotCall,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      dncPhoneReviewOpen: openDncPhoneItem(leads.id).mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(inArray(leads.id, ids));
  const found = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const row = found.get(id);
    if (!row || row.deletedAt || row.orgDeletedAt) {
      out.set(id, "not_found");
      continue;
    }
    const block = outreachBlock({ doNotCall: row.doNotCall, dncPhoneReviewOpen: row.dncPhoneReviewOpen });
    if (block) out.set(id, block);
  }
  return out;
}

/**
 * Throws unless the CRM may contact this lead now: NotFoundError for a lead
 * that doesn't exist or is in Trash, DoNotCallError for a do-not-call lead,
 * OutreachPausedError while a `dnc_phone` item is open on it.
 *
 * Inside a transaction the lead row is locked FOR SHARE, so it can't be
 * marked do not call between this check and the caller's commit. Callers
 * must still check who the person is (`requireUser()`, `canViewLead`).
 */
export async function assertOutreachAllowed(reader: Reader, leadId: string): Promise<void> {
  if (!isUuid(leadId)) throw new NotFoundError();
  const [row] = await reader
    .select({ id: leads.id, doNotCall: leads.doNotCall, deletedAt: leads.deletedAt, orgDeletedAt: organizations.deletedAt })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(eq(leads.id, leadId))
    .for("share", { of: leads })
    .limit(1);
  if (!row || row.deletedAt || row.orgDeletedAt) throw new NotFoundError();
  if (row.doNotCall) throw new DoNotCallError();
  const [open] = await reader
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_PHONE_REASON), isNull(reviewItems.resolvedAt)))
    .limit(1);
  if (open) throw new OutreachPausedError();
}

/** Why `assertEmailAllowed` refuses a lead whose "Email allowed" is No. */
export const EMAIL_NOT_ALLOWED_MESSAGE =
  "This lead's \"Email allowed\" is No. The CRM won't email it or add it to a campaign until someone records permission.";

/**
 * The guard for every email channel (unit 2.7; done rules all-features.md 2
 * and instantly.md 1 and 4): an Instantly campaign (unit 2.8), a reply through
 * Instantly (2.9), and email from the lead record (phase 4) must call it on
 * the server before they act, after their own `requireUser()` and visibility
 * check. It refuses everything `assertOutreachAllowed` refuses (a lead not
 * found or in Trash, do not call, outreach paused by a `dnc_phone` item), and
 * then, with DoNotEmailError:
 *  - a lead marked do not email (`leads.doNotEmail`: it unsubscribed or
 *    replied "stop" through Instantly; only an admin clears it);
 *  - a lead whose "Email allowed" is No.
 * Do not email doesn't block calls: `assertOutreachAllowed` alone ignores it.
 * Inside a transaction the lead row is locked FOR SHARE (by
 * `assertOutreachAllowed`), so the mark can't land between this check and the
 * caller's commit.
 */
export async function assertEmailAllowed(reader: Reader, leadId: string): Promise<void> {
  await assertOutreachAllowed(reader, leadId);
  const [row] = await reader
    .select({ doNotEmail: leads.doNotEmail, emailAllowed: leads.emailAllowed })
    .from(leads)
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row) throw new NotFoundError();
  if (row.doNotEmail) throw new DoNotEmailError();
  if (row.emailAllowed === "no") throw new DoNotEmailError(EMAIL_NOT_ALLOWED_MESSAGE);
}

/** An email address as the CRM compares them: trimmed, lower case; null when empty. */
export function emailKey(value: string | null | undefined): string | null {
  const key = (value ?? "").trim().toLowerCase();
  return key ? key : null;
}

/**
 * Address-level suppression (unit 2.8; done rule instantly.md 4): the
 * addresses among `emails` (compared trimmed and ignoring case) that
 * unsubscribed. An address counts as unsubscribed when
 *  - any lead, in Trash or not, marked do not email has it as its working or
 *    published email (2.7 marks every lead matched by either), or
 *  - Instantly reported an unsubscribe or a "stop" reply for it when no lead
 *    had it (an `instantly_unmatched` Review item with `unsubscribed`, open
 *    or resolved).
 * So a lead added or imported after its address unsubscribed is still
 * refused. Uses the 0015 expression indexes on `lower(btrim(...))`.
 */
export async function unsubscribedAddresses(reader: Reader, emails: (string | null | undefined)[]): Promise<Set<string>> {
  const keys = [...new Set(emails.map(emailKey).filter((e): e is string => e !== null))];
  const out = new Set<string>();
  if (!keys.length) return out;
  const working = sql<string>`lower(btrim(${leads.workingEmail}))`;
  const published = sql<string>`lower(btrim(${leads.publishedEmailCandidate}))`;
  // One after the other: inside a transaction they share one connection.
  const byWorking = await reader
    .select({ email: working })
    .from(leads)
    .where(and(eq(leads.doNotEmail, true), inArray(working, keys)));
  const byPublished = await reader
    .select({ email: published })
    .from(leads)
    .where(and(eq(leads.doNotEmail, true), inArray(published, keys)));
  // Unit 3.10 (several-contacts.md 6): every contact's email of a do-not-email lead too.
  const byContact = await reader
    .select({ email: sql<string>`lower(btrim(${leadContacts.email}))` })
    .from(leadContacts)
    .innerJoin(leads, eq(leadContacts.leadId, leads.id))
    .where(and(eq(leads.doNotEmail, true), inArray(sql`lower(btrim(${leadContacts.email}))`, keys)));
  const unmatched = await reader
    .select({ email: sql<string>`${reviewItems.details} ->> 'email'` })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.reason, "instantly_unmatched"),
        sql`${reviewItems.details} ->> 'unsubscribed' = 'true'`,
        inArray(sql`${reviewItems.details} ->> 'email'`, keys),
      ),
    );
  for (const row of [...byWorking, ...byPublished, ...byContact, ...unmatched]) if (row.email) out.add(row.email);
  return out;
}

/**
 * Throws AddressUnsubscribedError when `email` unsubscribed (see
 * `unsubscribedAddresses`). Every email channel calls it with the address it
 * would use, after `assertEmailAllowed`: unit 2.8's "Add to Instantly
 * campaign" under the lead's row lock, before Instantly is asked anything.
 */
export async function assertAddressNotUnsubscribed(reader: Reader, email: string): Promise<void> {
  if ((await unsubscribedAddresses(reader, [email])).size) throw new AddressUnsubscribedError();
}

/**
 * The guard for email to an address that need not be the lead's own (unit
 * 5.4's Reply goes to the received email's Reply-To, else its From; done rule
 * all-features.md 2). After `assertEmailAllowed` on the lead whose timeline it
 * is, this refuses the address itself when any lead has it as its working
 * email or published candidate and that lead is:
 *  - do not call (DoNotCallError), or paused by an open `dnc_phone` item
 *    (OutreachPausedError);
 *  - in Trash (ForbiddenError, as the dock: the CRM doesn't email a lead in Trash);
 *  - marked do not email, or "Email allowed" No (DoNotEmailError);
 * and then an address that unsubscribed (`unsubscribedAddresses`; what is left
 * by then is an unsubscribe Instantly reported while no lead had it), with
 * AddressUnsubscribedError. The same refusals, error classes and wording as
 * the dock's email to a typed address (src/server/dock.ts `routeAddress`).
 * Those leads' rows are locked FOR SHARE (in id order),
 * so none of them can be marked between this check and the caller's commit.
 */
export async function assertAddressEmailable(
  reader: Reader,
  email: string,
  {
    ignoreTrash = false,
  }: {
    /**
     * Unit 3.10: a new email to one of the lead's own contacts. A lead in Trash with the same address
     * doesn't refuse it (a merge leaves the merged lead in Trash with the address its contact brought
     * to the survivor); every other refusal stands.
     */
    ignoreTrash?: boolean;
  } = {},
): Promise<void> {
  const key = emailKey(email);
  if (!key) return;
  const rows = await reader
    .select({
      doNotCall: leads.doNotCall,
      doNotEmail: leads.doNotEmail,
      emailAllowed: leads.emailAllowed,
      deletedAt: leads.deletedAt,
      orgDeletedAt: organizations.deletedAt,
      paused: openDncPhoneItem(leads.id).mapWith(Boolean),
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    // Unit 3.10 (several-contacts.md 6): any lead one of whose contacts has the address, too.
    .where(leadHasEmail([key]))
    .orderBy(asc(leads.id))
    .for("share", { of: leads });
  if (rows.some((r) => r.doNotCall)) throw new DoNotCallError(DOCK_REFUSALS.emailDoNotCall);
  if (rows.some((r) => r.paused)) throw new OutreachPausedError(DOCK_REFUSALS.emailPaused);
  if (!ignoreTrash && rows.some((r) => r.deletedAt || r.orgDeletedAt)) throw new ForbiddenError(DOCK_REFUSALS.emailTrash);
  if (rows.some((r) => r.doNotEmail)) throw new DoNotEmailError(DOCK_REFUSALS.emailDoNotEmail);
  if (rows.some((r) => r.emailAllowed === "no" && !(ignoreTrash && (r.deletedAt || r.orgDeletedAt)))) {
    throw new DoNotEmailError(DOCK_REFUSALS.emailNotAllowed);
  }
  // Every lead with the address is emailable, so what's left is an unsubscribe Instantly reported while no lead
  // had it: the dock's wording, which names no lead.
  if ((await unsubscribedAddresses(reader, [key])).size) throw new AddressUnsubscribedError(DOCK_REFUSALS.emailUnsubscribed);
}

/** A do-not-call lead that has a given phone number. */
export interface DoNotCallPhoneMatch {
  leadId: string;
  organizationId: string;
  name: string;
  assignedRepId: string | null;
}

/**
 * Do-not-call leads (outside Trash) whose phone is `phone`, other than
 * `exceptLeadId`, oldest first, at most `limit`. A lead in Trash can't be
 * called by anyone, so it doesn't count.
 */
export async function doNotCallLeadsWithPhone(
  reader: Reader,
  phone: string,
  { exceptLeadId = null, limit = 50 }: { exceptLeadId?: string | null; limit?: number } = {},
): Promise<DoNotCallPhoneMatch[]> {
  return reader
    .select({
      leadId: leads.id,
      organizationId: organizations.id,
      name: organizations.name,
      assignedRepId: leads.assignedRepId,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        // Unit 3.10 (several-contacts.md 6): a do-not-call lead blocks every contact's number.
        leadHasPhone(phone),
        eq(leads.doNotCall, true),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
        exceptLeadId ? ne(leads.id, exceptLeadId) : undefined,
      ),
    )
    .orderBy(asc(organizations.createdAt), asc(leads.id))
    .limit(limit);
}

/** Whether the lead already has an open `dnc_phone` item (so it isn't added twice). */
export async function hasOpenDncPhoneItem(reader: Reader, leadId: string): Promise<boolean> {
  const [row] = await reader
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(and(eq(reviewItems.leadId, leadId), eq(reviewItems.reason, DNC_PHONE_REASON), isNull(reviewItems.resolvedAt)))
    .limit(1);
  return Boolean(row);
}

/** The timeline note on a lead paused by another lead's do-not-call mark. It names no other lead. */
export const PAUSED_BY_MARK_NOTE =
  "Outreach paused: this phone is also the number of another lead that was just marked do not call. Nothing in the CRM will call, text, email or export this lead to JustCall until the Review item is resolved.";

/**
 * Unit 2.4d: the timeline note on a lead paused because a lead that is
 * already do not call was just given its number. It names no other lead.
 */
export const PAUSED_BY_PHONE_CHANGE_NOTE =
  "Outreach paused: this phone was just added to another lead that is marked do not call. Nothing in the CRM will call, text, email or export this lead to JustCall until the Review item is resolved.";

/** A lead `pauseLeadsSharingPhone` paused: what its caller publishes after the commit. */
export interface PausedLead {
  leadId: string;
  previousAssignedRepId: string | null;
  row: typeof leadStatusHistory.$inferSelect;
  /** Unit 3.2a: the lead's rep, told of its `dnc_phone` Review item (empty when it has none). */
  notified?: string[];
}

/**
 * The do-not-call lead whose phone the other leads share, and the change
 * that set it off: it was just marked do not call (unit 2.4b), or, already do
 * not call, it was just given this phone (unit 2.4d).
 */
export interface DoNotCallMark {
  leadId: string;
  organizationId: string;
  organizationName: string;
  /** Its phone after the change (10 digits), or null. */
  phone: string | null;
  /** The person who made the change; null for JustCall and N8N. */
  markedById: string | null;
  /** Their name, "JustCall", or "N8N (workflow name)". */
  markedByName: string;
  /** Where the change came from, as on the timeline (N8N only ever gives a phone; it can't mark). */
  via: "manual" | "import" | "justcall" | "n8n";
  /** What happened to the do-not-call lead. Default `mark`. */
  cause?: DncPropagationCause;
  at: Date;
}

/**
 * Unit 2.4b (user decision 2026-12-20, option "a"): a lead was just marked do
 * not call, so every other lead outside Trash with the same phone that isn't
 * do not call itself is paused the 2.3c way: a `dnc_phone` Review item (the
 * same details as 2.3c's, plus `source: "dnc_propagation"` and who marked
 * which lead when), a timeline note, and a version bump. A lead that already
 * has an open `dnc_phone` item is already paused and is left alone.
 *
 * Runs inside the transaction that turned the flag on, which already holds
 * the marked lead's row lock; the shared leads are locked `FOR UPDATE` here
 * (in id order), then their items are written: lead → review item, the order
 * every writer uses. The work is a fixed number of statements however many
 * leads share the number. The caller publishes `lead.changed` for each
 * returned lead after its commit (`publishAppliedChange` does it for
 * `applyLeadChangeInTx`'s callers; a CSV import's `leads.imported` refreshes
 * every screen instead).
 *
 * Clearing the flag later doesn't undo any of this: each item pauses its lead
 * until someone resolves it.
 *
 * Unit 2.4d (user decision 2026-12-20, option "b"): the same happens when a
 * lead that is already do not call gets a new phone by any path
 * (`applyLeadChangeInTx` calls this with `cause: "phone_change"`): the item's
 * details then say `cause: "phone_change"`, `markedAt` is when the phone was
 * changed and `markedVia` the path that changed it, and the timeline note is
 * `PAUSED_BY_PHONE_CHANGE_NOTE`. An N8N change is written as N8N's
 * (`source: "n8n"`, the workflow's label as the author; done rule n8n.md 7).
 */
export async function pauseLeadsSharingPhone(tx: Tx, mark: DoNotCallMark): Promise<PausedLead[]> {
  const cause: DncPropagationCause = mark.cause ?? "mark";
  // Unit 3.10 (several-contacts.md 6): do not call blocks every contact of the lead, so a lead just marked
  // pauses the leads sharing any of its contacts' numbers; a new number (`phone_change`) pauses its sharers.
  const phones = new Set<string>(mark.phone ? [mark.phone] : []);
  if (cause === "mark") {
    const own = await tx
      .select({ phone: leadContacts.phone })
      .from(leadContacts)
      .where(and(eq(leadContacts.leadId, mark.leadId), sql`${leadContacts.phone} is not null`));
    for (const o of own) if (o.phone) phones.add(o.phone);
  }
  if (!phones.size) return [];
  const phoneList = [...phones];
  const sharers = await tx
    .select({
      id: leads.id,
      organizationId: leads.organizationId,
      status: leads.status,
      assignedRepId: leads.assignedRepId,
      phone: leads.phone,
    })
    .from(leads)
    .innerJoin(organizations, eq(leads.organizationId, organizations.id))
    .where(
      and(
        leadHasPhoneIn(phoneList),
        ne(leads.id, mark.leadId),
        eq(leads.doNotCall, false),
        isNull(leads.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .orderBy(asc(leads.id))
    .for("update", { of: leads });
  if (!sharers.length) return [];

  const open = await tx
    .select({ leadId: reviewItems.leadId })
    .from(reviewItems)
    .where(
      and(
        inArray(
          reviewItems.leadId,
          sharers.map((s) => s.id),
        ),
        eq(reviewItems.reason, DNC_PHONE_REASON),
        isNull(reviewItems.resolvedAt),
      ),
    );
  const alreadyPaused = new Set(open.map((o) => o.leadId));
  const toPause = sharers.filter((s) => !alreadyPaused.has(s.id));
  if (!toPause.length) return [];

  // Which of the numbers each paused lead shares (its working phone first, else one of its contacts').
  const sharedBy = new Map<string, string>();
  for (const s of toPause) if (s.phone && phones.has(s.phone)) sharedBy.set(s.id, s.phone);
  const viaContacts = toPause.filter((s) => !sharedBy.has(s.id));
  if (viaContacts.length) {
    const found = await tx
      .select({ leadId: leadContacts.leadId, phone: leadContacts.phone })
      .from(leadContacts)
      .where(
        and(
          inArray(
            leadContacts.leadId,
            viaContacts.map((s) => s.id),
          ),
          inArray(leadContacts.phone, phoneList),
        ),
      );
    for (const f of found) if (f.phone && !sharedBy.has(f.leadId)) sharedBy.set(f.leadId, f.phone);
  }
  const planFor = (leadId: string) =>
    sharedPhoneReview(sharedBy.get(leadId) ?? phoneList[0], [{ name: mark.organizationName, doNotCall: true }], { selfDoNotCall: false })!;
  // Unit 3.2a (done rule notifications.md 1(b)): each paused lead's rep is told of its Review item.
  const { notified } = await insertReviewItemsInTx(
    tx,
    toPause.map((s) => ({
      organizationId: s.organizationId,
      leadId: s.id,
      reason: planFor(s.id).reason,
      details: {
        ...planFor(s.id).details,
        source: DNC_PROPAGATION_SOURCE,
        markedLeadId: mark.leadId,
        markedOrganizationId: mark.organizationId,
        markedById: mark.markedById,
        markedByName: mark.markedByName,
        markedVia: mark.via,
        markedAt: mark.at.toISOString(),
        ...(cause === "phone_change" ? { cause } : {}),
      },
    })),
    mark.markedById ? personActor(mark.markedById) : labelActor(mark.markedByName),
  );
  const told = new Set(notified);
  const ids = toPause.map((s) => s.id);
  await tx
    .update(leads)
    .set({ version: sql`${leads.version} + 1`, updatedAt: new Date() })
    .where(inArray(leads.id, ids));
  const rows = await tx
    .insert(leadStatusHistory)
    .values(
      toPause.map((s) => ({
        leadId: s.id,
        kind: "note" as const,
        fromStatus: s.status,
        toStatus: s.status,
        source: mark.via,
        changedById: mark.markedById,
        actorLabel: mark.via === "n8n" ? mark.markedByName : null,
        note: cause === "phone_change" ? PAUSED_BY_PHONE_CHANGE_NOTE : PAUSED_BY_MARK_NOTE,
      })),
    )
    .returning();
  // Unit 6.3 (done rule platform.md 7): one row per paused lead, by whoever marked the other one.
  const actor = await auditActorFromHistory(tx, { changedById: mark.markedById, source: mark.via, actorLabel: mark.markedByName });
  const names = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, [...new Set(toPause.map((s) => s.organizationId))]));
  await audit(
    tx,
    toPause.map((s) => ({
      actor,
      action: "lead.paused" as const,
      target: { type: "lead" as const, id: s.id, label: names.find((n) => n.id === s.organizationId)?.name ?? "" },
      details: {
        organizationId: s.organizationId,
        cause,
        markedLeadId: mark.leadId,
        markedOrganization: mark.organizationName,
        timelineEntryId: rows.find((r) => r.leadId === s.id)?.id ?? null,
      },
    })),
  );
  // Unit 2.12: a paused lead leaves JustCall and its Instantly campaigns too;
  // the caller's publish (`publishAppliedChange`) or its own kick runs them.
  await queueOutreachRemovalsInTx(tx, ids, "paused");
  const rowByLead = new Map(rows.map((r) => [r.leadId, r]));
  return toPause.map((s) => ({
    leadId: s.id,
    previousAssignedRepId: s.assignedRepId,
    row: rowByLead.get(s.id)!,
    notified: s.assignedRepId && told.has(s.assignedRepId) ? [s.assignedRepId] : [],
  }));
}
