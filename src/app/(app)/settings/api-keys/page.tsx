import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ApiKeysManager } from "@/components/settings/api-keys-manager";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { listApiKeys } from "@/server/api-keys";
import { requireUser } from "@/server/auth";

export const metadata: Metadata = {
  title: "API keys",
  description: "Keys for the CRM's read-only API.",
};

const DESCRIPTION =
  "Keys for other tools to read the CRM through its API: organizations, leads, calls, emails, tasks and users. A key sees everything an admin sees and can't change anything. The API is described in docs/api.md.";

/**
 * Settings → API keys (unit 6.2, done rule platform.md 4). Admins only: a rep
 * gets the not-found page, and every server function behind this page calls
 * `requireAdmin()` anyway.
 */
export default function ApiKeysSettingsPage() {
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
  const keys = await listApiKeys();
  return (
    <>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy" data-tour="settings-breadcrumb">
        <Link href="/settings" className="underline-offset-2 hover:text-carbon hover:underline">
          Settings
        </Link>
      </nav>
      <PageHeader title="API keys" description={DESCRIPTION} />
      <div className="mt-6" data-tour="api-keys-manager">
        <ApiKeysManager keys={keys} />
      </div>
    </>
  );
}

function Skeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="API keys" description={DESCRIPTION} />
      <ListSkeleton rows={3} />
      <p className="sr-only">Loading API keys</p>
    </div>
  );
}
