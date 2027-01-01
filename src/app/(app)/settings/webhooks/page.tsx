import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { WebhooksManager } from "@/components/settings/webhooks-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { listWebhooks } from "@/server/webhooks";

export const metadata: Metadata = {
  title: "Webhooks",
  description: "URLs the CRM tells when something happens.",
};

const DESCRIPTION =
  "URLs the CRM posts to when a lead is created, changes status or gets a rep, a call is logged or a lead replies. Each post is signed with the webhook's secret and tried again for 24 hours until it gets through. Details in docs/api.md.";

/**
 * Settings → Webhooks (unit 6.2, done rule platform.md 6). Admins only: a rep
 * gets the not-found page, and every server function behind this page calls
 * `requireAdmin()` anyway.
 */
export default function WebhooksSettingsPage() {
  return (
    <PageBody>
      <Suspense fallback={<Skeleton />}>
        <Content />
      </Suspense>
    </PageBody>
  );
}

async function Content() {
  const user = await requireUser();
  if (user.role !== "admin") notFound();
  const hooks = await listWebhooks();
  return (
    <>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy" data-tour="settings-breadcrumb">
        <Link href="/settings" className="underline-offset-2 hover:text-carbon hover:underline">
          Settings
        </Link>
      </nav>
      <PageHeader title="Webhooks" description={DESCRIPTION} />
      <div className="mt-6" data-tour="webhooks-manager">
        <WebhooksManager webhooks={hooks} />
      </div>
    </>
  );
}

function Skeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Webhooks" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <p className="sr-only">Loading webhooks</p>
    </div>
  );
}
