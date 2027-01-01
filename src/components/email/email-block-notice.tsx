"use client";

import Link from "next/link";
import type { EmailBlock, EmailBlocker, EmailFix } from "@/lib/email-blockers";
import { useWorkspace } from "@/components/workspace/workspace-provider";
import { AddEmailButton, type RepairLead } from "./email-repair";

/**
 * Unit 8.3 (rep-workflow-fixes.md section 3): a blocked email or invite, the
 * same on Today, Emails due, the lead panel, the tasks and Meetings. The
 * strongest restriction first, then every other blocker (the address, the
 * shared mailbox, the company calendar), each with who can resolve it and,
 * for a viewer allowed to, the correction: Review Email allowed, Clear do not
 * email, Open Do Not Call, Open the Review item, Add email / Confirm this
 * address, or Settings for the mailbox or calendar. The block itself comes
 * from src/lib/email-blockers.ts (`deriveEmailBlock`); this only shows it.
 *
 * `onLead`: on the lead's own panel, the corrections made on the lead open
 * there (Email allowed in Edit details). A notice elsewhere on the panel (a
 * task) uses the panel's own control (Work's, or the stop row's Clear do not
 * email); on a list they open the lead in the slide-over. The row's own action (Write email, Prepare invite, Verify
 * outcome / Reschedule) stays with the row.
 */
export function EmailBlockNotice({
  block,
  lead,
  onLead,
  className = "",
}: {
  block: EmailBlock;
  lead: RepairLead;
  /** On the lead's panel: opens its Edit details (for Email allowed). Absent: the correction opens the lead. */
  onLead?: { editDetails?: () => void };
  className?: string;
}) {
  if (!block.primary) return null;
  return (
    <div
      className={`mt-2 rounded-panel border border-stop bg-sheet px-3 py-2 ${className}`}
      data-email-block={block.primary.code}
      data-email-action={block.action}
      data-email-system={block.systemRead ? "read" : "pending"}
      role="note"
      aria-label="Why this email can't go now"
    >
      <ul className="space-y-1.5">
        {block.blockers.map((blocker, index) => (
          <li key={blocker.code} data-email-blocker={blocker.code} data-email-blocker-rank={index === 0 ? "primary" : "additional"}>
            <p className="text-sm leading-relaxed wrap-break-word">
              <span className={index === 0 ? "font-semibold text-stop" : "font-semibold"}>{blocker.text}</span>{" "}
              <span className="text-copy" data-email-resolver>
                {blocker.resolver}
              </span>
            </p>
            {blocker.fix ? <FixControl blocker={blocker} lead={lead} onLead={onLead} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

const FIX_CLASS = "mt-1 inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy";

function FixControl({ blocker, lead, onLead }: { blocker: EmailBlocker; lead: RepairLead; onLead?: { editDetails?: () => void } }) {
  const { openLead } = useWorkspace();
  const fix = blocker.fix!;
  if (fix.href) {
    return (
      <Link href={fix.href} className={FIX_CLASS} data-email-fix={fix.kind}>
        {fix.label}
      </Link>
    );
  }
  if (fix.kind === "add_email" || fix.kind === "confirm_address") return <AddEmailButton lead={lead} className="mt-1" />;
  // Made on the lead itself: Email allowed (its details) or Clear do not email (the lead's own stop row).
  if (onLead?.editDetails && fix.kind === "edit_permission") {
    const editDetails = onLead.editDetails;
    return (
      <button
        type="button"
        onClick={(event) => {
          const panel = event.currentTarget.closest<HTMLElement>("dialog, [role='dialog'], [data-organization-record]");
          editDetails();
          // Edit details opens with its first field focused; the field this is about is Email allowed.
          window.setTimeout(() => {
            const field = panel?.querySelector<HTMLElement>('select[id$="-emailAllowed"]');
            field?.focus();
            field?.scrollIntoView({ block: "center" });
          }, 50);
        }}
        className={FIX_CLASS}
        data-email-fix={fix.kind}
      >
        {fix.label}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={(event) => {
        // On the lead's own panel (the slide-over or the record) the correction is already on screen: use it.
        const there = panelControl(event.currentTarget, fix.kind);
        if (there) {
          there.scrollIntoView({ block: "center" });
          there.click();
          return;
        }
        openLead(lead.id);
      }}
      className={FIX_CLASS}
      data-email-fix={fix.kind}
    >
      {fix.label}
    </button>
  );
}

/**
 * The same correction on the lead panel this notice is in, if it is in one:
 * Work's "Review Email allowed" (it opens Edit details), or the stop row's
 * "Clear do not email". Null on a list (Today, Emails due, Meetings).
 */
function panelControl(from: HTMLElement, kind: EmailFix["kind"]): HTMLElement | null {
  const panel = from.closest<HTMLElement>('dialog, [role="dialog"], [data-organization-record]');
  if (!panel) return null;
  const found =
    kind === "edit_permission"
      ? panel.querySelector<HTMLElement>('[data-work="blocker"] [data-email-fix="edit_permission"]')
      : kind === "clear_do_not_email"
        ? (panel.querySelector('[data-do-not-email="yes"]')?.parentElement?.querySelector<HTMLElement>("button") ?? null)
        : null;
  return found && found !== from ? found : null;
}
