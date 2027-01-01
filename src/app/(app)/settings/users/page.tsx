import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { UsersManager } from "@/components/settings/users-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { SHARED_SENDER_NOT_CONNECTED } from "@/lib/shared-sender";
import { formatEasternMoment } from "@/lib/time";
import { requireUser } from "@/server/auth";
import { getSharedMailbox } from "@/server/gmail-connect";
import { getUsersOverview } from "@/server/user-admin";

export const metadata: Metadata = {
  title: "Users",
  description: "Approve new sign-ins, add or remove people, and change roles and permissions.",
};

const DESCRIPTION =
  "Approve people who signed up, add someone ahead of time, change roles and permissions, and disable or remove accounts.";

/**
 * Settings → Users (unit 1.3). Admins only: a rep sees an "Admins only" page,
 * and every server function behind this page calls `requireAdmin()` anyway.
 */
export default function UsersPage() {
  return (
    <PageBody>
      <Suspense fallback={<UsersSkeleton />}>
        <UsersContent />
      </Suspense>
    </PageBody>
  );
}

async function UsersContent() {
  const user = await requireUser();
  if (user.role !== "admin") return <AdminsOnly />;
  const [overview, mailbox] = await Promise.all([getUsersOverview(), getSharedMailbox()]);
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Users" description={DESCRIPTION} />
      {/* Unit 2.15: nobody connects their own Gmail any more; the one shared mailbox, once. */}
      <p
        className="mt-4 rounded-chip bg-sheet px-4 py-2 text-sm leading-snug wrap-break-word"
        data-shared-mailbox={mailbox.connected ? "connected" : "not-connected"}
        data-tour="users-mailbox"
      >
        {mailbox.connected ? (
          <>
            Every email from the CRM goes out from <span className="font-semibold break-all">{mailbox.from}</span>: connected
            {mailbox.connectedAt ? ` ${formatEasternMoment(mailbox.connectedAt)}` : ""}.
          </>
        ) : (
          <>
            <span className="font-semibold text-stop">{SHARED_SENDER_NOT_CONNECTED}.</span> Nobody can send email from the CRM until{" "}
            {mailbox.email} connects it on Settings.
          </>
        )}
      </p>
      <div className="mt-6" data-tour="users-manager">
        <UsersManager overview={overview} />
      </div>
    </>
  );
}

function Breadcrumb() {
  return (
    <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy" data-tour="settings-breadcrumb">
      <Link href="/settings" className="underline-offset-2 hover:text-carbon hover:underline">
        Settings
      </Link>
    </nav>
  );
}

function AdminsOnly() {
  return (
    <>
      <Breadcrumb />
      <PageHeader title="Users" />
      <section
        aria-labelledby="admins-only"
        className="mt-6 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6"
      >
        <h2 id="admins-only" className="text-lg font-bold">
          Admins only
        </h2>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          Only admins can approve sign-ups and change who can use the CRM. If someone needs approving or your
          permissions need changing, ask one of the admins.
        </p>
        <Link
          href="/today"
          className="mt-4 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          Back to Today
        </Link>
      </section>
    </>
  );
}

function UsersSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Users" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <ListSkeleton rows={6} />
      <p className="sr-only">Loading users</p>
    </div>
  );
}
