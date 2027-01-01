"use client";

import Link from "next/link";
import { startTransition, useOptimistic, useState } from "react";
import { markDoNotCallAction } from "@/app/actions/leads";
import { dismissDuplicateAction, resolveReviewItemAction } from "@/app/actions/review";
import {
  REVIEW_REASON_HINTS,
  REVIEW_REASON_LABELS,
  type DncMarkView,
  type ReviewGroup,
  type ReviewItemView,
} from "@/lib/import-types";
import { callNumberLabel } from "@/lib/call-review";
import { formatPhone } from "@/lib/phone";
import { formatEasternMoment, formatEasternTime } from "@/lib/time";
import { useLocalChanges } from "@/components/workspace/live";
import { useToast } from "@/components/workspace/toasts";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { CallReviewItem, type RunReviewAction } from "./call-review-item";
import { DuplicatePairItem } from "./duplicate-pair-item";
import { MergeDialog } from "./merge-dialog";
import { EmailReviewItem } from "./email-review-item";

/**
 * Review's list: unresolved items grouped by reason. The organization's name
 * opens its lead in the slide-over; "Mark resolved" (admins, and the rep the
 * lead is assigned to) hides the item at once and rolls back if refused.
 * Calls that matched no lead or several show the call and the ways to sort
 * it out (`CallReviewItem`, unit 2.2).
 */
export function ReviewList({ groups, total }: { groups: ReviewGroup[]; total: number }) {
  const [resolved, markResolved] = useOptimistic<Set<string>, string>(new Set(), (current, id) => new Set([...current, id]));
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const local = useLocalChanges();
  // Unit 3.4b: the pair item whose merge view is open. Held here, not in the item, so the result screen
  // stays when the merged item leaves the list.
  const [merging, setMerging] = useState<string | null>(null);
  const mergeDialog = merging ? <MergeDialog itemId={merging} onClose={() => setMerging(null)} /> : null;

  // Every action on a row: the row leaves at once (the counts follow) and the
  // server's refresh confirms it; if the server refuses, it comes back with
  // the reason (an item someone else already sorted out stays gone, because
  // that answer refreshes the page too).
  const run: RunReviewAction = (item, perform, done) => {
    setBusy(item.id);
    startTransition(async () => {
      markResolved(item.id);
      const result = await perform();
      setBusy(null);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: done(result.data), tone: "done" });
    });
  };

  const resolve = (item: ReviewItemView) =>
    run(item, () => resolveReviewItemAction(item.id), () => `Marked ${item.organizationName ?? "the item"} resolved.`);

  // Unit 3.4a: "Not a duplicate" closes a pair's item and remembers the pair (on the server).
  const dismissDuplicate = (item: ReviewItemView) =>
    run(item, () => dismissDuplicateAction(item.id), () => "Marked not a duplicate. The pair won't be raised again unless a new match appears.");

  // Unit 5.4: dismissing an email that matched no lead is resolving its item (the server clears its text).
  const dismissEmail = (item: ReviewItemView) =>
    run(item, () => resolveReviewItemAction(item.id), () => "Dismissed the email. Its text is deleted from the CRM.");

  // Unit 2.3c: a lead whose phone is a do-not-call lead's number can be
  // marked do not call itself, which also resolves its item (on the server).
  const markDoNotCall = (item: ReviewItemView) =>
    run(
      item,
      () => markDoNotCallAction(item.leadId!, "Its phone is also the number of a do-not-call lead (marked from Review)."),
      (lead) => {
        local.apply(lead);
        return `Marked ${item.organizationName ?? "the lead"} do not call. The item is resolved.`;
      },
    );

  const left = total - resolved.size;
  if (left <= 0) {
    return (
      <>
        <div className="mt-6 rounded-panel border border-dashed border-ruling bg-sheet px-5 py-10 text-center" data-tour="review-items">
          <p className="text-base font-semibold">Nothing to review</p>
          <p className="mt-1 text-sm text-copy">Imports and calls add items here when a record needs a person to look at it.</p>
        </div>
        {mergeDialog}
      </>
    );
  }

  // The same shape as the empty state above (a fragment, then the merge view), so the merge view stays
  // mounted when the merge empties the list.
  return (
    <>
    <div className="mt-6 space-y-8" data-tour="review-items">
      <p className="text-sm text-copy" aria-live="polite">
        {left.toLocaleString("en-US")} {left === 1 ? "item needs" : "items need"} attention.
      </p>
      {groups.map((group) => {
        const items = group.items.filter((i) => !resolved.has(i.id));
        const groupLeft = group.total - (group.items.length - items.length);
        if (groupLeft <= 0) return null;
        return (
          <section key={group.reason} aria-labelledby={`review-${group.reason}`} data-review-group={group.reason}>
            <h2 id={`review-${group.reason}`} className="text-lg font-bold">
              {group.label} <span className="font-normal text-copy">({groupLeft.toLocaleString("en-US")})</span>
            </h2>
            <p className="mt-0.5 max-w-[65ch] text-sm text-copy">{REVIEW_REASON_HINTS[group.reason]}</p>
            <ul className="mt-3 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
              {items.map((item) =>
                item.duplicate ? (
                  <DuplicatePairItem
                    key={item.id}
                    item={item}
                    pair={item.duplicate}
                    busy={busy === item.id}
                    onDismiss={() => dismissDuplicate(item)}
                    onMerge={() => setMerging(item.id)}
                  />
                ) : item.email ? (
                  <EmailReviewItem
                    key={item.id}
                    item={item}
                    email={item.email}
                    busy={busy === item.id}
                    run={run}
                    onResolve={() => dismissEmail(item)}
                  />
                ) : item.call ? (
                  <CallReviewItem
                    key={item.id}
                    item={item}
                    call={item.call}
                    busy={busy === item.id}
                    run={run}
                    onResolve={() => resolve(item)}
                  />
                ) : (
                  <ReviewRow
                    key={item.id}
                    item={item}
                    busy={busy === item.id}
                    onResolve={() => resolve(item)}
                    onMarkDoNotCall={item.canMarkDoNotCall ? () => markDoNotCall(item) : undefined}
                  />
                ),
              )}
            </ul>
            {group.total > group.items.length ? (
              <p className="mt-2 text-sm text-copy">
                Showing the latest {group.items.length} of {group.total.toLocaleString("en-US")}.
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
    {mergeDialog}
    </>
  );
}

/**
 * The open review items of one organization, on its record page (unit 1.5):
 * the same wording and the same "Mark resolved" (and who may use it) as
 * Review, titled by reason instead of by organization.
 */
export function OrganizationReviewItems({ items }: { items: ReviewItemView[] }) {
  const [resolved, markResolved] = useOptimistic<Set<string>, string>(new Set(), (current, id) => new Set([...current, id]));
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const left = items.filter((i) => !resolved.has(i.id));

  const act = (item: ReviewItemView, perform: () => ReturnType<typeof resolveReviewItemAction>, done: string) => {
    setBusy(item.id);
    startTransition(async () => {
      markResolved(item.id);
      const result = await perform();
      setBusy(null);
      if (!result.ok) {
        toast({ message: result.error, tone: "error" });
        return;
      }
      toast({ message: done, tone: "done" });
    });
  };
  const resolve = (item: ReviewItemView) =>
    act(item, () => resolveReviewItemAction(item.id), `Marked "${REVIEW_REASON_LABELS[item.reason]}" resolved.`);
  // Unit 3.4a: the pair's item shows on both organizations' records.
  const dismissDuplicate = (item: ReviewItemView) =>
    act(item, () => dismissDuplicateAction(item.id), "Marked not a duplicate. The pair won't be raised again unless a new match appears.");

  if (left.length === 0) return <p className="mt-2 text-sm text-copy">Nothing to review on this organization.</p>;
  return (
    <ul className="mt-2 divide-y divide-ruling overflow-hidden rounded-panel border border-ruling bg-sheet">
      {left.map((item) =>
        item.duplicate ? (
          <DuplicatePairItem
            key={item.id}
            item={item}
            pair={item.duplicate}
            busy={busy === item.id}
            onDismiss={() => dismissDuplicate(item)}
            onRecord
          />
        ) : (
          <ReviewRow key={item.id} item={item} busy={busy === item.id} onResolve={() => resolve(item)} onRecord />
        ),
      )}
    </ul>
  );
}

function describe(item: ReviewItemView): string {
  const d = item.details;
  switch (item.reason) {
    case "rep_not_matched": {
      const candidates = Number(d.candidates ?? 0);
      return candidates > 1
        ? `The file named "${String(d.repName ?? "")}", and ${candidates} people have that first name. Left unassigned.`
        : `The file named "${String(d.repName ?? "")}", who isn't an approved user. Left unassigned.`;
    }
    case "missing_phone":
      return d.problem === "not_us_number"
        ? `The phone "${String(d.phone ?? "")}" isn't a 10-digit US number.`
        : d.addedBy === "hand"
          ? "It was added without a phone number."
          : d.addedBy === "n8n"
            ? "N8N sent it without a phone number."
            : "The file had no phone number.";
    case "dnc_phone":
      return describeDncPhone(item);
    case "possible_duplicate": {
      const matches = item.matches ?? [];
      if (!matches.length) return "The organization it matched is no longer in the CRM.";
      const parts = matches.map((m) => {
        const why = m.reasons.map((r) => (r === "ein" ? "same EIN" : "same name and domain")).join(" and ");
        return `${m.visible ? m.name : "an organization assigned to another rep"}${why ? ` (${why})` : ""}`;
      });
      return `Looks like ${parts.join(", ")}, already in the CRM. Nothing was merged.`;
    }
    case "duplicate_phone": {
      // Never list the item's own organization among "the others".
      const listed = (d.organizations as string[] | undefined) ?? [];
      const names = listed.filter((name) => name !== item.organizationName);
      const totalOthers = Math.max(names.length, Number(d.otherCount ?? listed.length) - (listed.length - names.length));
      const phone = formatPhone(String(d.phone ?? ""));
      // Reps get a count only: the other organizations may be another rep's.
      if (names.length === 0) {
        return totalOthers > 1
          ? `${phone} is also the number for ${totalOthers} other organizations.`
          : `${phone} is also the number for another organization.`;
      }
      const shown = names.slice(0, 3).join(", ");
      const rest = totalOthers - Math.min(names.length, 3);
      const more = rest > 0 ? ` and ${rest} more` : "";
      return `${phone} is also the number for ${shown}${more}.`;
    }
    case "csv_row_invalid": {
      const errors = (d.errors as string[] | undefined) ?? [];
      const dnc = !d.doNotCall
        ? ""
        : d.doNotCallMarked === false
          ? " The row says do not call, but no lead matched it, so nothing was marked."
          : " The row says do not call; the same organization was marked do not call.";
      return `${errors.join(". ")}.${dnc}`;
    }
    case "email_set_aside":
      return describeSetAside(d);
    default:
      return typeof d.note === "string" ? d.note : "";
  }
}

/**
 * Unit 5.4, `email_set_aside`: the email the inbox poll couldn't store, named
 * so an admin can find it in Gmail (sender, subject and date when its headers
 * could be read; always the Gmail id and what went wrong).
 */
function describeSetAside(d: Record<string, unknown>): string {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const from = text(d.fromEmail) ? (text(d.fromName) ? `${text(d.fromName)} <${text(d.fromEmail)}>` : text(d.fromEmail)) : null;
  const received = text(d.receivedAt);
  const parts = [
    from ? `From ${from}` : "Its sender couldn't be read",
    text(d.subject) ? `subject '${text(d.subject)}'` : null,
    received ? `received ${formatEasternMoment(received)}` : null,
  ].filter(Boolean);
  const tries = Number(d.failures ?? 3);
  return `${parts.join(", ")}. Gmail id ${text(d.gmailMessageId) ?? "unknown"}. Storing it failed ${tries} times (${text(d.error) ?? "unknown error"}), so the CRM set it aside and went on reading. Find it in Gmail, deal with it by hand, then mark this resolved.`;
}

/**
 * A `dnc_phone` item (unit 2.3c): which do-not-call lead has the number now.
 * Another rep's lead is never named to a rep ("a do-not-call lead assigned to
 * another rep"); the server sends no name or id for it.
 */
function describeDncPhone(item: ReviewItemView): string {
  const phone = formatPhone(String(item.details.phone ?? ""));
  const matches = item.matches ?? [];
  const paused = "Outreach to this lead is paused until this is resolved.";
  if (item.dncMark) {
    // Unit 2.4b: on Review the headline says which mark caused it; on the
    // record it is the title, so the sentence doesn't repeat it.
    const now = matches.length
      ? `Both have ${phone}.`
      : `No do-not-call lead has ${phone} now (cleared or moved to Trash), but the item stays until someone resolves it.`;
    return `${now} ${paused}`;
  }
  if (!matches.length) {
    return `${phone} was the number of a do-not-call lead, but none has it now (cleared or moved to Trash). ${paused}`;
  }
  const named = matches.filter((m) => m.visible).map((m) => m.name);
  const hiddenCount = matches.length - named.length;
  const hidden = hiddenCount
    ? hiddenCount === 1
      ? "a do-not-call lead assigned to another rep"
      : `${hiddenCount} do-not-call leads assigned to other reps`
    : null;
  const who = [named.length ? `${named.join(", ")} (do not call)` : null, hidden].filter(Boolean).join(" and ");
  return `${phone} is also the number of ${who}. ${paused}`;
}

/**
 * Unit 2.4b: "Phone matches Red Bank Free Clinic, marked do not call today at
 * 2:58 PM ET by Waleed". Another rep's lead is "a lead assigned to another
 * rep", with no name and no one who marked it (the server sends neither).
 *
 * Unit 2.4d, a do-not-call lead given this phone: "Phone matches Red Bank
 * Free Clinic, a do-not-call lead given this number today at 2:58 PM ET by
 * Waleed"; for another rep's lead, "Phone matches a do-not-call lead assigned
 * to another rep, given this number today at 2:58 PM ET".
 */
function dncMarkHeadline(mark: DncMarkView): string {
  const visible = Boolean(mark.visible && mark.name);
  const when = mark.day ? `${mark.day} at ${formatEasternTime(mark.at)} ET` : `on ${formatEasternMoment(mark.at)}`;
  const by = mark.byName
    ? mark.via === "import"
      ? ` by ${mark.byName} in a CSV import`
      : ` by ${mark.byName}`
    : mark.via === "justcall"
      ? " by JustCall"
      : "";
  if (mark.cause === "phone_change") {
    return visible
      ? `Phone matches ${mark.name}, a do-not-call lead given this number ${when}${by}`
      : `Phone matches a do-not-call lead assigned to another rep, given this number ${when}${by}`;
  }
  const who = visible ? mark.name : "a lead assigned to another rep";
  return `Phone matches ${who}, marked do not call ${when}${by}`;
}

/** Where an item came from: the import's file and row, or who added or edited it by hand (unit 2.3c). */
function sourceOf(d: Record<string, unknown>): string | null {
  // Unit 2.5: an N8N push ("Added by N8N (Prospect research)").
  if (d.addedBy === "n8n") return `Added by ${typeof d.addedByName === "string" ? d.addedByName : "N8N"}, `;
  if (typeof d.fileName === "string") return `From ${d.fileName}${typeof d.line === "number" ? `, row ${d.line}` : ""}, `;
  if (d.addedBy === "hand") {
    return `Added by hand${typeof d.addedByName === "string" ? ` by ${d.addedByName}` : ""}${d.fromCallId ? " from a call" : ""}, `;
  }
  if (typeof d.editedByName === "string") return `Phone changed by ${d.editedByName}, `;
  // Unit 2.7: bounces and unknown addresses reported by Instantly.
  if (d.source === "instantly") return "From Instantly, ";
  return null;
}

function ReviewRow({
  item,
  busy,
  onResolve,
  onMarkDoNotCall,
  onRecord = false,
}: {
  item: ReviewItemView;
  busy: boolean;
  onResolve: () => void;
  /** `dnc_phone` on Review (unit 2.3c): mark this lead do not call too, which resolves the item. */
  onMarkDoNotCall?: () => void;
  /** On the organization's own page: titled by reason, no links to the organization. */
  onRecord?: boolean;
}) {
  const { openLead } = useWorkspace();
  const d = item.details;
  const source = sourceOf(d);
  // Unit 2.3b: a wrong number is titled by the number; the organization is the line under it.
  const wrongNumber = item.reason === "wrong_number" && typeof d.callId === "string";
  const title = wrongNumber
    ? `Wrong number reported by JustCall for ${callNumberLabel(typeof d.phone === "string" ? d.phone : null)}`
    : onRecord
    ? item.dncMark
      ? dncMarkHeadline(item.dncMark)
      : REVIEW_REASON_LABELS[item.reason]
    : item.organizationName ??
      (typeof d.organization === "string" && d.organization
        ? d.organization
        : item.reason === "unmatched_call" || item.reason === "multi_match_call"
          ? "A JustCall call"
          : item.reason === "instantly_unmatched"
            ? `Instantly email to ${typeof d.email === "string" ? d.email : "an unknown address"}`
            : item.reason === "email_unmatched"
              ? `Email from ${typeof d.fromEmail === "string" ? d.fromEmail : "an unknown address"}`
              : item.reason === "email_set_aside"
                ? `Email the CRM couldn't store${typeof d.fromEmail === "string" ? `, from ${d.fromEmail}` : ""}`
                : "Row without an organization name");
  return (
    <li data-review-item={item.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        {wrongNumber ? (
          <>
            <p className="font-semibold break-words">{title}</p>
            {/* The item is on the lead, so only people who may see the lead see it (and its name). */}
            {!onRecord && item.leadId && item.organizationName ? (
              <button
                type="button"
                onClick={() => openLead(item.leadId!)}
                className="text-left text-[0.9375rem] font-semibold break-words text-copy underline underline-offset-2 hover:text-carbon"
              >
                {item.organizationName}
              </button>
            ) : null}
          </>
        ) : onRecord ? (
          <p className="font-semibold break-words">{title}</p>
        ) : item.leadId ? (
          <button
            type="button"
            onClick={() => openLead(item.leadId!)}
            className="text-left font-semibold break-words underline-offset-2 hover:underline"
          >
            {title}
          </button>
        ) : (
          <p className="font-semibold break-words">{title}</p>
        )}
        {item.reason === "dnc_phone" ? (
          <p className="mt-1 inline-block rounded-chip border border-stop px-2 py-0.5 text-xs font-bold text-stop">
            Outreach paused
          </p>
        ) : null}
        {item.reason === "dnc_call" ? (
          <p className="mt-1 inline-block rounded-chip border border-stop px-2 py-0.5 text-xs font-bold text-stop">
            Do not call
          </p>
        ) : null}
        {item.reason === "removal_failed" ? (
          <p
            data-removal-failed={typeof item.details.target === "string" ? item.details.target : undefined}
            className="mt-1 inline-block rounded-chip border border-stop px-2 py-0.5 text-xs font-bold text-stop"
          >
            {item.details.target === "justcall"
              ? "May still be in JustCall"
              : item.details.target === "sales_dialer"
                ? "May still be in a Sales Dialer campaign"
                : "Instantly may still be emailing it"}
          </p>
        ) : null}
        {item.dncMark && !onRecord ? (
          <p data-dnc-mark className="mt-1 text-[0.9375rem] font-semibold break-words">
            {dncMarkHeadline(item.dncMark)}
          </p>
        ) : null}
        <p className="mt-0.5 text-[0.9375rem] break-words">{describe(item)}</p>
        <p className="mt-0.5 text-xs text-copy">
          {source ?? ""}
          {formatEasternMoment(item.createdAt)}
          {item.leadId ? `. ${item.assignedRepName ? `Assigned to ${item.assignedRepName}` : "Unassigned"}` : ""}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {item.leadId && !onRecord ? (
          <Link
            href={`/organizations?q=${encodeURIComponent(item.organizationName ?? "")}`}
            className="inline-flex min-h-10 items-center rounded-chip px-2 text-sm font-semibold text-copy underline-offset-2 hover:text-carbon hover:underline"
          >
            Find in Organizations
          </Link>
        ) : null}
        {onMarkDoNotCall ? (
          <button
            type="button"
            onClick={onMarkDoNotCall}
            disabled={busy}
            aria-label={`Mark do not call: ${title}`}
            className="min-h-10 rounded-chip border border-stop bg-sheet px-3 text-sm font-semibold text-stop hover:bg-wash disabled:opacity-50"
          >
            Mark do not call
          </button>
        ) : null}
        {item.canResolve ? (
          <button
            type="button"
            onClick={onResolve}
            disabled={busy}
            aria-label={`Mark resolved: ${title}`}
            className="min-h-10 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50"
          >
            Mark resolved
          </button>
        ) : (
          <span className="text-xs text-copy">An admin or the assigned rep resolves this</span>
        )}
      </div>
    </li>
  );
}
