import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import {
  duplicateDismissals,
  leadContacts,
  leads,
  organizationNameKeySql,
  organizations,
  reviewItems,
  users,
  websiteDomainKeySql,
} from "@/db/schema";
import {
  matchableDomainKey,
  newSignals,
  orderedPair,
  organizationNameKey,
  organizationPlace,
  placeSignals,
  readSignals,
  websiteDomainKey,
  type DuplicateSignal,
} from "@/lib/duplicates";
import type { DuplicatePairView, DuplicateSideView, ReviewReason } from "@/lib/import-types";
import { isUuid } from "@/lib/lead-query";
import { parseAddressState } from "@/lib/lead-zone";
import { requireUser, type CurrentUser } from "@/server/auth";
import { audit } from "./audit";
import { ForbiddenError, NotFoundError } from "./errors";
import { canViewLead } from "./lead-access";
import { displayName } from "./lead-summary";
import { isSystemActor, notificationActorOf, systemActorLabel, type Actor, type Tx } from "./leads";
import { leadHasEmail } from "./contact-store";
import { insertReviewItemsInTx } from "./notifications";

/**
 * Duplicate detection (unit 3.4a; done rules `docs/done/duplicates.md` 1, 2,
 * 3, 5). After an organization or its lead is saved by hand (record edit,
 * slide-over edit, "Use as working email", Add organization, the email given
 * with an outcome) or filled by N8N, `checkForDuplicates` compares it with
 * every other organization outside Trash and raises a "Possible duplicate
 * organization" Review item for each pair that matches. The save paths call
 * it with one line, inside their own transaction, after their writes.
 *
 * Signals (rule 2; what counts as "the same" is src/lib/duplicates.ts):
 *  - `email`: an email address (working email or published candidate, of any
 *    lead outside Trash) is also one of the other organization's;
 *  - `domain`: the website domain (from Domain or Website) is the other's;
 *  - `name_state`: the normalised name and the mailing address's state are
 *    the other's, and `name_city` when the city is too (the stronger match,
 *    listed on the item; never a new signal by itself);
 *  - `ein`: the same nine-digit EIN (unit 2.3c's hand-add check, kept here so
 *    Add organization raises one item per pair, not two).
 * Phone matches stay with 2.3c (`duplicate_phone`, `dnc_phone`).
 *
 * Every lookup is an indexed query (`organizations_name_key_idx`,
 * `organizations_domain_key_idx`, `organizations_website_key_idx`,
 * `organizations_ein_idx`, `leads_working_email_match_idx`,
 * `leads_published_email_match_idx`); only the handful of organizations with
 * the same name are read to compare their states in JavaScript, because the
 * state comes from a free-text address (`parseAddressState`).
 *
 * Rule 3: one open item per unordered pair (`review_items.pair_low_id`,
 * `pair_high_id`, unique while open). A pair that already has an open item
 * gets the new signals added to it. A pair someone marked "Not a duplicate"
 * (`duplicate_dismissals`) is raised again only for a signal that wasn't
 * present then.
 *
 * Rule 5: nothing here writes to `organizations` or `leads`: nothing is
 * merged, moved to Trash or changed. Merge (unit 3.4b, admins only) is
 * src/server/merge.ts (`mergeDuplicatePair`), with the same pair lock.
 */

/** At most this many pairs are raised or updated by one save (the strongest first); the rest wait for the next save. */
export const MAX_PAIRS_PER_SAVE = 20;
/** Rows read per signal lookup. */
const LOOKUP_LIMIT = 200;

type Reader = Database | Tx;

export interface DuplicateCheckResult {
  /** New items raised. */
  raised: number;
  /** Open items that got a new signal. */
  updated: number;
  /** `["possible_duplicate"]` when an item was raised, for the callers' reports. */
  reasons: ReviewReason[];
  /** Reps told of a new item (unit 3.2a); the caller publishes after its commit. */
  notified: string[];
}

const NOTHING: DuplicateCheckResult = { raised: 0, updated: 0, reasons: [], notified: [] };

const NINE_DIGITS = /^\d{9}$/;

/** The organization's keys, or null when it is in Trash or gone. */
async function loadKeys(reader: Reader, organizationId: string) {
  const [org] = await reader
    .select({
      id: organizations.id,
      name: organizations.name,
      ein: organizations.ein,
      domain: organizations.domain,
      website: organizations.website,
      mailingAddress: organizations.mailingAddress,
      deletedAt: organizations.deletedAt,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!org || org.deletedAt) return null;
  // The email keys are read as the database computes them (`lower(btrim(…))`, the expression of the two
  // email indexes), so a non-ASCII address compares exactly as the index has it, whatever the locale.
  const leadRows = await reader
    .select({
      id: leads.id,
      workingEmail: sql<string | null>`lower(btrim(${leads.workingEmail}))`,
      published: sql<string | null>`lower(btrim(${leads.publishedEmailCandidate}))`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id));
  const emails = new Set<string>();
  for (const l of leadRows) {
    for (const value of [l.workingEmail, l.published]) {
      if (value) emails.add(value);
    }
  }
  // Unit 3.10 (done rule several-contacts.md 5): every contact's email of its leads is a key too.
  if (leadRows.length) {
    const contactRows = await reader
      .select({ email: sql<string | null>`lower(btrim(${leadContacts.email}))` })
      .from(leadContacts)
      .where(
        inArray(
          leadContacts.leadId,
          leadRows.map((l) => l.id),
        ),
      );
    for (const c of contactRows) if (c.email) emails.add(c.email);
  }
  const domains = new Set<string>();
  for (const value of [org.domain, org.website]) {
    const key = matchableDomainKey(value);
    if (key) domains.add(key);
  }
  const ein = org.ein?.trim() ?? "";
  return {
    id: org.id,
    firstLeadId: leadRows[0]?.id ?? null,
    nameKey: organizationNameKey(org.name),
    place: organizationPlace(org.mailingAddress),
    ein: NINE_DIGITS.test(ein) ? ein : null,
    emails: [...emails],
    domains: [...domains],
  };
}

/** Other organizations outside Trash that match, with their signals. */
async function findMatches(reader: Reader, keys: NonNullable<Awaited<ReturnType<typeof loadKeys>>>) {
  const found = new Map<string, Set<DuplicateSignal>>();
  const add = (id: string, signals: DuplicateSignal[]) => {
    const set = found.get(id) ?? new Set<DuplicateSignal>();
    for (const s of signals) set.add(s);
    found.set(id, set);
  };
  const others = and(isNull(organizations.deletedAt), ne(organizations.id, keys.id))!;

  if (keys.emails.length) {
    const rows = await reader
      .selectDistinct({ id: leads.organizationId })
      .from(leads)
      .innerJoin(organizations, eq(leads.organizationId, organizations.id))
      .where(
        and(
          others,
          isNull(leads.deletedAt),
          // Unit 3.10 (several-contacts.md 5): any contact's email of the other organization's leads too.
          leadHasEmail(keys.emails),
        ),
      )
      .limit(LOOKUP_LIMIT);
    for (const r of rows) add(r.id, ["email"]);
  }

  if (keys.domains.length) {
    const list = sql.join(
      keys.domains.map((d) => sql`${d}`),
      sql`, `,
    );
    const rows = await reader
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          others,
          or(sql`${websiteDomainKeySql(organizations.domain)} in (${list})`, sql`${websiteDomainKeySql(organizations.website)} in (${list})`),
        ),
      )
      .limit(LOOKUP_LIMIT);
    for (const r of rows) add(r.id, ["domain"]);
  }

  if (keys.nameKey && keys.place) {
    const rows = await reader
      .select({ id: organizations.id, mailingAddress: organizations.mailingAddress })
      .from(organizations)
      .where(and(others, sql`${organizationNameKeySql(organizations.name)} = ${keys.nameKey}`))
      .limit(LOOKUP_LIMIT);
    for (const r of rows) {
      const signals = placeSignals(keys.place, organizationPlace(r.mailingAddress));
      if (signals.length) add(r.id, signals);
    }
  }

  if (keys.ein) {
    const rows = await reader
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(others, eq(organizations.ein, keys.ein)))
      .limit(LOOKUP_LIMIT);
    for (const r of rows) add(r.id, ["ein"]);
  }

  // Strongest first: more signals, then the city match, then the older id order for a stable cut.
  return [...found.entries()]
    .map(([id, set]) => ({ id, signals: readSignals([...set]) }))
    .sort(
      (a, b) =>
        b.signals.length - a.signals.length ||
        Number(b.signals.includes("name_city")) - Number(a.signals.includes("name_city")) ||
        (a.id < b.id ? -1 : 1),
    );
}

/** Serialises everything that raises, updates or dismisses one pair's item (Postgres; PGlite runs one transaction at a time). */
async function lockPair(tx: Tx, low: string, high: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`properlypr:duplicate-pair:${low}:${high}`}))`);
}

/** Unit 3.4b: the same pair lock for the merge (src/server/merge.ts), taken after its lead and organization locks. */
export const lockDuplicatePair = lockPair;

/**
 * Compares one organization (just saved, inside the caller's transaction,
 * after its writes) with every other organization outside Trash, and raises
 * or updates the "Possible duplicate organization" items (see the module
 * comment). `actor` is who saved it: a person, or N8N. An organization in
 * Trash, or gone, is not checked.
 *
 * The new item sits on this organization and its first lead, so the 1.4 rules
 * decide who sees it (admins; reps who may see that lead), and that lead's rep
 * is notified (unit 3.2a). Nothing here writes to either organization or lead.
 */
export async function checkForDuplicates(tx: Tx, organizationId: string, actor: Actor): Promise<DuplicateCheckResult> {
  const keys = await loadKeys(tx, organizationId);
  if (!keys) return NOTHING;
  if (!keys.emails.length && !keys.domains.length && !(keys.nameKey && keys.place) && !keys.ein) return NOTHING;
  const matches = (await findMatches(tx, keys)).slice(0, MAX_PAIRS_PER_SAVE);
  if (!matches.length) return NOTHING;

  // Who saved the organization, for the item's source line ("Found when Sehar saved it").
  const by = isSystemActor(actor)
    ? { savedVia: actor.system, savedByName: systemActorLabel(actor) }
    : { savedVia: "person", savedById: actor.id, savedByName: displayName(actor) };
  const at = new Date();
  const result: DuplicateCheckResult = { raised: 0, updated: 0, reasons: [], notified: [] };

  // Locks in one order (the pair's), so two saves can't wait on each other.
  const pairs = matches
    .map((m) => ({ ...m, pair: orderedPair(keys.id, m.id) }))
    .sort((a, b) => (`${a.pair[0]}:${a.pair[1]}` < `${b.pair[0]}:${b.pair[1]}` ? -1 : 1));
  for (const { signals, pair } of pairs) {
    const [low, high] = pair;
    await lockPair(tx, low, high);
    const [open] = await tx
      .select({ id: reviewItems.id, details: reviewItems.details })
      .from(reviewItems)
      .where(and(eq(reviewItems.pairLowId, low), eq(reviewItems.pairHighId, high), isNull(reviewItems.resolvedAt)))
      .for("update")
      .limit(1);
    if (open) {
      // Rule 3: the pair's one open item lists every signal that matched.
      const had = readSignals(open.details?.signals);
      const all = readSignals([...had, ...signals]);
      if (all.length === had.length) continue;
      await tx
        .update(reviewItems)
        .set({
          details: { ...(open.details ?? {}), signals: all, signalsAddedAt: at.toISOString(), signalsAddedByName: by.savedByName },
          updatedAt: at,
        })
        .where(eq(reviewItems.id, open.id));
      result.updated++;
      continue;
    }
    const [dismissal] = await tx
      .select({ signals: duplicateDismissals.signals })
      .from(duplicateDismissals)
      .where(and(eq(duplicateDismissals.lowOrganizationId, low), eq(duplicateDismissals.highOrganizationId, high)))
      .limit(1);
    const dismissed = readSignals(dismissal?.signals);
    if (!newSignals(signals, dismissed).length) continue;
    const inserted = await insertReviewItemsInTx(
      tx,
      [
        {
          organizationId: keys.id,
          leadId: keys.firstLeadId,
          reason: "possible_duplicate",
          pairLowId: low,
          pairHighId: high,
          details: {
            signals,
            dismissedSignals: dismissed,
            otherOrganizationId: low === keys.id ? high : low,
            ...by,
            savedAt: at.toISOString(),
          },
        },
      ],
      notificationActorOf(actor),
    );
    result.raised++;
    result.notified.push(...inserted.notified);
  }
  if (result.raised) result.reasons.push("possible_duplicate");
  result.notified = [...new Set(result.notified)];
  return result;
}

/** `checkForDuplicates` for the organization of a lead (a save that starts from the lead). */
export async function checkLeadForDuplicates(tx: Tx, leadId: string, actor: Actor): Promise<DuplicateCheckResult> {
  const [row] = await tx.select({ organizationId: leads.organizationId }).from(leads).where(eq(leads.id, leadId)).limit(1);
  return row ? checkForDuplicates(tx, row.organizationId, actor) : NOTHING;
}

// --- On Review ---------------------------------------------------------------------------

/**
 * For Review's `visibleTo` (src/server/review.ts): a pair item leaves Review
 * while either organization is in Trash (its own organization is already
 * covered there; this adds the other one).
 */
export function pairOutsideTrashSql(): SQL {
  return sql`(${reviewItems.pairLowId} is null or not exists (select 1 from ${organizations} as dup_org where dup_org.id in (${reviewItems.pairLowId}, ${reviewItems.pairHighId}) and dup_org.deleted_at is not null))`;
}

/** A review row as src/server/review.ts reads it (the fields used here). */
interface PairRow {
  id: string;
  reason: string;
  organizationId: string | null;
  assignedRepId: string | null;
  details: Record<string, unknown> | null;
  pairLowId: string | null;
  pairHighId: string | null;
}

const HIDDEN_SIDE: DuplicateSideView = {
  visible: false,
  organizationId: null,
  leadId: null,
  name: null,
  place: null,
  domain: null,
  workingEmail: null,
  assignedRepName: null,
  status: null,
  leadCount: null,
  doNotCall: null,
};

/**
 * Unit 3.4a: both organizations of each pair item, side by side, as this
 * person may see them (read now, not when the item was raised). For a rep,
 * an organization they may not see (another rep's, or with another rep's
 * lead) is `HIDDEN_SIDE`: no name, id or field reaches the browser.
 */
export async function loadDuplicatePairViews(db: Reader, user: CurrentUser, rows: PairRow[]): Promise<Map<string, DuplicatePairView>> {
  const out = new Map<string, DuplicatePairView>();
  const pairRows = rows.filter((r) => r.reason === "possible_duplicate" && r.pairLowId && r.pairHighId);
  if (!pairRows.length) return out;
  const ids = [...new Set(pairRows.flatMap((r) => [r.pairLowId!, r.pairHighId!]))];
  const orgRows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      domain: organizations.domain,
      website: organizations.website,
      mailingAddress: organizations.mailingAddress,
      assignedRepId: organizations.assignedRepId,
    })
    .from(organizations)
    .where(inArray(organizations.id, ids));
  const leadRows = await db
    .select({
      id: leads.id,
      organizationId: leads.organizationId,
      assignedRepId: leads.assignedRepId,
      status: leads.status,
      workingEmail: leads.workingEmail,
      doNotCall: leads.doNotCall,
      repName: users.name,
      repEmail: users.email,
    })
    .from(leads)
    .leftJoin(users, eq(leads.assignedRepId, users.id))
    .where(and(inArray(leads.organizationId, ids), isNull(leads.deletedAt)))
    .orderBy(asc(leads.createdAt), asc(leads.id));

  const sides = new Map<string, DuplicateSideView>();
  for (const org of orgRows) {
    const orgLeads = leadRows.filter((l) => l.organizationId === org.id);
    // The leads' rule: a rep never learns another rep's organization.
    const visible = canViewLead(user, org.assignedRepId) && orgLeads.every((l) => canViewLead(user, l.assignedRepId));
    if (!visible) {
      sides.set(org.id, HIDDEN_SIDE);
      continue;
    }
    const first = orgLeads[0];
    const place = parseAddressState(org.mailingAddress);
    sides.set(org.id, {
      visible: true,
      organizationId: org.id,
      leadId: first?.id ?? null,
      name: org.name,
      place: place ? (place.city ? `${place.city}, ${place.state}` : place.state) : null,
      domain: websiteDomainKey(org.domain) ?? websiteDomainKey(org.website),
      workingEmail: first?.workingEmail?.trim() || null,
      assignedRepName: first?.repEmail ? displayName({ name: first.repName, email: first.repEmail }) : null,
      status: first?.status ?? null,
      leadCount: orgLeads.length,
      doNotCall: first ? first.doNotCall : null,
    });
  }

  for (const r of pairRows) {
    const own = r.organizationId === r.pairHighId ? r.pairHighId! : r.pairLowId!;
    const other = own === r.pairLowId ? r.pairHighId! : r.pairLowId!;
    const a = sides.get(own) ?? HIDDEN_SIDE;
    const b = sides.get(other) ?? HIDDEN_SIDE;
    out.set(r.id, {
      signals: readSignals(r.details?.signals),
      dismissedSignals: readSignals(r.details?.dismissedSignals),
      organizations: [a, b],
      canDismiss: canDismiss(user, r.assignedRepId, a.visible && b.visible),
      // Unit 3.4b (rules 4 and 5): Merge is admins' only; `mergeDuplicatePair` checks again.
      canMerge: user.role === "admin" && a.visible && b.visible,
    });
  }
  return out;
}

/**
 * "Not a duplicate": an admin, or the rep the item's lead is assigned to (who
 * may resolve any item on their lead) when they may also see the other
 * organization; a rep can't vouch for a record they can't open.
 */
function canDismiss(user: CurrentUser, assignedRepId: string | null, bothVisible: boolean): boolean {
  if (user.role === "admin") return true;
  return assignedRepId !== null && assignedRepId === user.id && bothVisible;
}

/**
 * "Not a duplicate" on a pair item (rule 3): closes it (`resolvedAt`,
 * `resolvedById`, `details.resolution = "not_duplicate"`) and remembers the
 * pair with the item's signals in `duplicate_dismissals` (adding them to an
 * earlier row for the pair), so duplicate detection raises the pair again
 * only for a signal that wasn't present. Neither organization nor its leads
 * are touched (rule 5): no field, no timeline row, no version.
 *
 * Refused: not a pair item, already resolved or gone, or an organization or
 * the item's lead in Trash (`NotFoundError`, the answer for an item no
 * longer on Review); a
 * person who isn't an admin or the item's rep with both organizations in
 * view (`ForbiddenError`).
 *
 * Unit 3.4b: `mergeDuplicatePair` (src/server/merge.ts) takes the same pair
 * and item locks, after the two organizations' leads and rows.
 */
export async function dismissDuplicate(itemId: string): Promise<{ id: string }> {
  const user = await requireUser();
  const db = await getDb();
  const gone = "That item was already resolved or no longer exists.";
  if (typeof itemId !== "string" || !isUuid(itemId)) throw new NotFoundError(gone);
  await db.transaction(async (tx) => {
    const [peek] = await tx
      .select({ low: reviewItems.pairLowId, high: reviewItems.pairHighId })
      .from(reviewItems)
      .where(eq(reviewItems.id, itemId))
      .limit(1);
    if (!peek?.low || !peek.high) throw new NotFoundError(gone);
    await lockPair(tx, peek.low, peek.high);
    const [item] = await tx
      .select({
        id: reviewItems.id,
        reason: reviewItems.reason,
        resolvedAt: reviewItems.resolvedAt,
        organizationId: reviewItems.organizationId,
        details: reviewItems.details,
        pairLowId: reviewItems.pairLowId,
        pairHighId: reviewItems.pairHighId,
        leadId: reviewItems.leadId,
        assignedRepId: leads.assignedRepId,
        leadDeletedAt: leads.deletedAt,
      })
      .from(reviewItems)
      .leftJoin(leads, eq(reviewItems.leadId, leads.id))
      .where(eq(reviewItems.id, itemId))
      .for("update", { of: reviewItems })
      .limit(1);
    if (!item || item.resolvedAt || item.reason !== "possible_duplicate" || !item.pairLowId || !item.pairHighId) {
      throw new NotFoundError(gone);
    }
    // Items with an organization in Trash aren't on Review, so they can't be resolved either.
    const inTrash = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(inArray(organizations.id, [item.pairLowId, item.pairHighId]), sql`${organizations.deletedAt} is not null`))
      .limit(1);
    // So does an item whose own lead is in Trash (Review's `visibleTo`).
    if (inTrash.length || item.leadDeletedAt) throw new NotFoundError(gone);
    // A rep who can't see the item (Review's rule: it is on a lead of theirs or nobody's) doesn't learn it exists.
    if (user.role !== "admin" && (!item.leadId || !canViewLead(user, item.assignedRepId))) throw new NotFoundError(gone);
    const view = (await loadDuplicatePairViews(tx, user, [item])).get(item.id);
    if (!view?.canDismiss) {
      throw new ForbiddenError(
        "Only an admin, or the rep this organization is assigned to when they can see both records, can mark this not a duplicate.",
      );
    }
    const signals = readSignals(item.details?.signals);
    const at = new Date();
    await tx
      .update(reviewItems)
      .set({
        resolvedAt: at,
        resolvedById: user.id,
        details: { ...(item.details ?? {}), resolution: "not_duplicate" },
        updatedAt: at,
      })
      .where(eq(reviewItems.id, itemId));
    // Unit 6.3 (done rule platform.md 7): the pair, by organization.
    const names = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(inArray(organizations.id, [item.pairLowId, item.pairHighId]));
    const nameOf = (id: string) => names.find((n) => n.id === id)?.name ?? "an organization";
    await audit(tx, {
      actor: user,
      action: "review_item.duplicate_dismissed",
      target: { type: "review_item", id: itemId, label: `Not a duplicate: ${nameOf(item.pairLowId)} / ${nameOf(item.pairHighId)}` },
      before: { resolvedAt: null },
      after: { resolvedAt: at, resolution: "not_duplicate" },
      details: { organizationIds: [item.pairLowId, item.pairHighId], signals },
    });
    const [earlier] = await tx
      .select({ id: duplicateDismissals.id, signals: duplicateDismissals.signals })
      .from(duplicateDismissals)
      .where(and(eq(duplicateDismissals.lowOrganizationId, item.pairLowId), eq(duplicateDismissals.highOrganizationId, item.pairHighId)))
      .limit(1);
    const remembered = readSignals([...(earlier?.signals ?? []), ...signals]);
    if (!remembered.length) return;
    if (earlier) {
      await tx
        .update(duplicateDismissals)
        .set({ signals: remembered, dismissedById: user.id, reviewItemId: itemId, updatedAt: at })
        .where(eq(duplicateDismissals.id, earlier.id));
    } else {
      await tx.insert(duplicateDismissals).values({
        lowOrganizationId: item.pairLowId,
        highOrganizationId: item.pairHighId,
        signals: remembered,
        dismissedById: user.id,
        reviewItemId: itemId,
      });
    }
  });
  return { id: itemId };
}
