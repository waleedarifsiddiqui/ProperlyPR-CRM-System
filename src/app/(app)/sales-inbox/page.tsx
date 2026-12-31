import type { Metadata } from "next";
import { Suspense } from "react";
import { EmailsDueList } from "@/components/sales-inbox/emails-due";
import { InboxTabs } from "@/components/sales-inbox/inbox-tabs";
import { InboxView } from "@/components/sales-inbox/inbox-view";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { parseInboxQuery } from "@/lib/sales-inbox";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import { requireUser } from "@/server/auth";
import { NotFoundError } from "@/server/errors";
import { countInboxUnread, getInboxEmail, listEmailsDue, listInbox } from "@/server/sales-inbox";
import { listTeam } from "@/server/team";

const section = getSection("sales-inbox");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

function description(admin: boolean): string {
  return admin
    ? `Replies to ${SHARED_SENDER_EMAIL} on every lead, newest first, and the follow-up emails due today. Times are Pakistan time (PKT).`
    : `Replies to ${SHARED_SENDER_EMAIL} on your leads and unassigned leads, newest first, and your follow-up emails due today. Times are Pakistan time (PKT).`;
}

/**
 * Sales inbox (unit 5.1; done rules docs/done/inbox-templates.md 1–4). Two
 * tabs: the inbox (received emails on leads, src/server/sales-inbox.ts) and
 * Emails due (follow-up email steps due today or overdue). The query lives in
 * the URL (`parseInboxQuery`), so a filtered view or an open email can be
 * shared and the back button works. The server functions run `requireUser()`
 * and apply each person's visibility; the page's data refreshes on every
 * remote lead or task change (LiveProvider), so a reply the inbox poll reads
 * appears without a reload.
 */
export default function SalesInboxPage({ searchParams }: PageProps<"/sales-inbox">) {
  return (
    <PageBody wide>
      <Suspense fallback={<InboxSkeleton />}>
        <InboxContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function InboxContent({ searchParams }: Pick<PageProps<"/sales-inbox">, "searchParams">) {
  const user = await requireUser();
  const admin = user.role === "admin";
  const query = parseInboxQuery(await searchParams);
  const team = await listTeam();

  if (query.tab === "due") {
    const [due, unread] = await Promise.all([listEmailsDue({ owner: query.rep }), countInboxUnread()]);
    return (
      <>
        <PageHeader title={section.label} description={description(admin)} />
        <InboxTabs tab="due" unread={unread} due={due.items.length} />
        <EmailsDueList data={due} team={team} />
      </>
    );
  }

  const [inbox, due, open] = await Promise.all([
    listInbox(query),
    listEmailsDue(),
    query.email
      ? getInboxEmail(query.email).catch((error: unknown) => {
          if (error instanceof NotFoundError) return null;
          throw error;
        })
      : null,
  ]);
  return (
    <>
      <PageHeader title={section.label} description={description(admin)} />
      <InboxTabs tab="inbox" unread={inbox.unread} due={due.items.length} />
      <InboxView inbox={inbox} query={query} team={team} viewerId={user.id} admin={admin} open={open} />
    </>
  );
}

function InboxSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} />
      <span className="mt-3 block h-4 w-96 max-w-full rounded-chip bg-wash" />
      <div className="mt-5 flex flex-wrap gap-2">
        {[10, 9, 6, 5, 5].map((w, i) => (
          <span key={i} className="block h-10 rounded-chip bg-wash" style={{ width: `${w}rem` }} />
        ))}
      </div>
      <ListSkeleton rows={8} />
      <p className="sr-only">Loading the inbox</p>
    </div>
  );
}
