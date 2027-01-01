import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { formatEasternMoment } from "@/lib/time";
import type { OutreachLogEntry } from "@/lib/dock";
import { requireUser } from "@/server/auth";
import { listOutreachLog } from "@/server/dock";

export const metadata: Metadata = {
  title: "My calls and emails",
  description: "Calls and emails from the dock to numbers and addresses that aren't on any lead.",
};

/**
 * "My calls and emails" (unit 2.14; docs/done/dock.md rule 4): the dock's
 * calls and emails to a number or address no lead has, which are on no
 * lead's timeline. Reached from the dock (dialer and compose panel) and from
 * Settings. A rep sees their own; an admin sees everyone's (with who). The
 * server function filters; nothing here is the check.
 */
export default function CallsAndEmailsPage() {
  return (
    <PageBody>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy" data-tour="settings-breadcrumb">
        <Link href="/settings" className="underline-offset-2 hover:text-carbon hover:underline">
          Settings
        </Link>
      </nav>
      <Suspense fallback={<ListSkeleton rows={4} />}>
        <History />
      </Suspense>
    </PageBody>
  );
}

async function History() {
  const user = await requireUser();
  const admin = user.role === "admin";
  const rows = await listOutreachLog();
  return (
    <>
      <PageHeader
        title={admin ? "Calls and emails from the dock" : "My calls and emails"}
        description={
          admin
            ? "Everyone's calls and emails from the dock to numbers and addresses that aren't on any lead, newest first. Those to a lead are on its timeline."
            : "Your calls and emails from the dock to numbers and addresses that aren't on any lead, newest first. Those to a lead are on its timeline."
        }
      />
      {rows.length ? (
        <ul aria-label="Calls and emails" className="mt-6 divide-y divide-ruling rounded-panel border border-ruling bg-sheet" data-tour="dock-log">
          {rows.map((row) => (
            <Row key={row.id} row={row} showWho={admin} />
          ))}
        </ul>
      ) : (
        <p className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6 text-[0.9375rem] leading-relaxed text-copy" data-tour="dock-log">
          Nothing yet. A call or email from the dock to a number or address that isn&apos;t on any lead shows up here.
        </p>
      )}
    </>
  );
}

function Row({ row, showWho }: { row: OutreachLogEntry; showWho: boolean }) {
  const call = row.channel === "call";
  return (
    <li className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3" data-outreach-log={row.channel}>
      <span
        className={`shrink-0 rounded-chip px-2 py-0.5 text-xs font-semibold ${call ? "bg-wash text-carbon" : "bg-slip-wash text-carbon"}`}
      >
        {call ? "Call" : "Email"}
      </span>
      <span className="min-w-0 font-semibold break-all">{call ? row.phoneDisplay : row.email}</span>
      {row.subject ? <span className="min-w-0 basis-full text-sm break-words text-copy sm:basis-auto">“{row.subject}”</span> : null}
      <span className="ml-auto shrink-0 text-sm text-copy">
        {showWho ? `${row.mine ? "You" : row.byName} · ` : ""}
        <time dateTime={row.at}>{formatEasternMoment(row.at)}</time>
      </span>
    </li>
  );
}
