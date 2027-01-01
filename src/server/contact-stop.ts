import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db/client";
import { leadContacts, leadStatusHistory, leads, reviewItems, tasks, users } from "@/db/schema";
import { contactWithRole, isContactRole } from "@/lib/contacts";
import type { LeadSummary } from "@/lib/lead-types";
import { contactStopKind, type ContactStop } from "@/lib/outreach";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * R06 (done rules second-walkthrough-runs.md, Run 1): the stored contact stop
 * is authoritative for actions, lists and dispatch.
 *
 * - Actions: `assertOutreachAllowed` and `assertEmailAllowed`
 *   (src/server/outreach.ts) refuse them on the server, as before.
 * - Lists and dispatch: every actionable queue and every job that would put a
 *   lead in front of a rep or contact it reads the stop through the two SQL
 *   conditions below, so they agree on what "stopped" means:
 *   `notContactStopped()` (do not call, or paused by an open `dnc_phone`
 *   Review item: every channel) and `notEmailStopped()` (that, or do not
 *   email: for email work).
 * - The record and the slide-over: `loadContactStop` says who set the stop,
 *   when and why, for the one "Contact stopped" state they show.
 *
 * The conditions name the `leads` table as it is (not an alias), as every
 * caller joins it.
 */

type Reader = Database | Tx;

/** An open `dnc_phone` Review item on the row's lead (its phone matches a do-not-call lead). */
const pausedSql = sql`exists (select 1 from ${reviewItems} where ${reviewItems.leadId} = ${leads.id} and ${reviewItems.reason} = 'dnc_phone' and ${reviewItems.resolvedAt} is null)`;

/** True for a lead nobody may call, text, email, export or dial (do not call, or paused). */
export function contactStoppedSql(): SQL<boolean> {
  return sql<boolean>`(${leads.doNotCall} = true or ${pausedSql})`;
}

/** The lead may be worked on every channel: not do not call and not paused. */
export function notContactStopped(): SQL {
  return sql`(${leads.doNotCall} = false and not ${pausedSql})`;
}

/** The lead may be emailed as far as its stops go: not do not call, not paused, not do not email. */
export function notEmailStopped(): SQL {
  return sql`(${leads.doNotCall} = false and ${leads.doNotEmail} = false and not ${pausedSql})`;
}

/**
 * A task that is still work as far as the lead's stops go: a custom task (not
 * outreach), or a call, email or follow-up on a lead that isn't stopped, and
 * not an email to send (Send info) on a lead marked do not email.
 */
export function taskNotStopped(): SQL {
  return sql`(${tasks.type} = 'custom' or (${notContactStopped()} and (${tasks.type} <> 'send_info' or ${leads.doNotEmail} = false)))`;
}

const markers = alias(users, "contact_stop_markers");

/** Who set a do-not-call mark, from its timeline row: the person, else where it came from. */
function markedBy(row: { actorName: string | null; actorEmail: string | null; actorLabel: string | null; source: string }): string | null {
  if (row.actorEmail) return displayName({ name: row.actorName, email: row.actorEmail });
  if (row.actorLabel) return row.actorLabel;
  switch (row.source) {
    case "import":
      return "Import";
    case "justcall":
      return "JustCall";
    case "n8n":
      return "N8N";
    case "instantly":
      return "Instantly";
    case "crm":
      return "CRM (automatic)";
    default:
      return null;
  }
}

/**
 * The lead's contact stop for the record and the slide-over, or null when
 * nothing stops contacting it. Strongest first: do not call (who, when and
 * the reason from the timeline row that turned the flag on), a paused phone
 * (the open Review item), then do not email (the lead's own columns). The
 * caller has already checked that the person may see the lead.
 */
export async function loadContactStop(
  reader: Reader,
  lead: Pick<LeadSummary, "id" | "doNotCall" | "outreachBlock" | "doNotEmail" | "doNotEmailReason" | "doNotEmailAt">,
): Promise<ContactStop | null> {
  const kind = contactStopKind(lead);
  if (!kind) return null;
  const alsoDoNotEmail = kind !== "do_not_email" && lead.doNotEmail;

  if (kind === "do_not_call") {
    const [mark] = await reader
      .select({
        note: leadStatusHistory.note,
        source: leadStatusHistory.source,
        createdAt: leadStatusHistory.createdAt,
        actorLabel: leadStatusHistory.actorLabel,
        actorName: markers.name,
        actorEmail: markers.email,
      })
      .from(leadStatusHistory)
      .leftJoin(markers, eq(leadStatusHistory.changedById, markers.id))
      .where(and(eq(leadStatusHistory.leadId, lead.id), eq(leadStatusHistory.marksDoNotCall, true)))
      .orderBy(desc(leadStatusHistory.createdAt), desc(leadStatusHistory.id))
      .limit(1);
    // Unit 3.10 (several-contacts.md 6): the contact who asked, shown beside the stop (its own line, so the
    // reason is what was typed, without the "Asked by" line the mark's row adds).
    const [asked] = await reader
      .select({ name: leadContacts.name, role: leadContacts.role })
      .from(leads)
      .innerJoin(leadContacts, eq(leads.doNotCallContactId, leadContacts.id))
      .where(eq(leads.id, lead.id))
      .limit(1);
    const reason = (mark?.note ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("Asked by: "))
      .join("\n")
      .trim();
    return {
      kind,
      reason: reason || null,
      byName: mark ? markedBy(mark) : null,
      at: mark ? mark.createdAt.toISOString() : null,
      alsoDoNotEmail,
      askedBy: asked ? contactWithRole({ name: asked.name, role: isContactRole(asked.role) ? asked.role : "other" }) : null,
    };
  }

  if (kind === "dnc_phone_review") {
    const [item] = await reader
      .select({ createdAt: reviewItems.createdAt })
      .from(reviewItems)
      .where(and(eq(reviewItems.leadId, lead.id), eq(reviewItems.reason, "dnc_phone"), isNull(reviewItems.resolvedAt)))
      .orderBy(desc(reviewItems.createdAt))
      .limit(1);
    return {
      kind,
      reason: "Its phone is also the number of a lead marked do not call.",
      byName: "CRM (automatic)",
      at: item ? item.createdAt.toISOString() : null,
      alsoDoNotEmail,
    };
  }

  // Do not email: who set it (null when Instantly did: an unsubscribe or a "stop" reply).
  const [row] = await reader
    .select({ byName: markers.name, byEmail: markers.email })
    .from(leads)
    .leftJoin(markers, eq(leads.doNotEmailById, markers.id))
    .where(eq(leads.id, lead.id))
    .limit(1);
  return {
    kind,
    reason: lead.doNotEmailReason?.trim() || null,
    byName: row?.byEmail ? displayName({ name: row.byName, email: row.byEmail }) : "Instantly",
    at: lead.doNotEmailAt,
    alsoDoNotEmail: false,
  };
}
