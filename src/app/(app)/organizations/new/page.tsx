import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AddOrganizationForm } from "@/components/organizations/add-organization-form";
import { PageBody, PageHeader } from "@/components/shell/page";
import { requireUser } from "@/server/auth";
import { canAssignReps } from "@/server/lead-access";
import { listTeam } from "@/server/team";

export const metadata: Metadata = {
  title: "Add organization",
  description: "Add one organization and its contact by hand.",
};

const DESCRIPTION =
  "Add one organization and its contact by hand. Only the name is required; nonprofit details can stay empty. The lead starts as New, and you'll be told if it looks like an organization already in the CRM.";

/**
 * Add organization (unit 1.7): every approved user. `requireUser()` here, and
 * `createOrganization` (src/server/organizations.ts) checks again, including
 * who may pick a rep other than themselves.
 */
export default function AddOrganizationPage() {
  return (
    <PageBody>
      <Suspense fallback={<AddSkeleton />}>
        <AddContent />
      </Suspense>
    </PageBody>
  );
}

async function AddContent() {
  const user = await requireUser();
  const team = await listTeam();
  return (
    <>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy">
        <Link href="/organizations" className="underline-offset-2 hover:text-carbon hover:underline">
          Organizations
        </Link>
      </nav>
      <PageHeader title="Add organization" description={DESCRIPTION} />
      <AddOrganizationForm userId={user.id} canAssign={canAssignReps(user)} team={team} />
    </>
  );
}

function AddSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Add organization" description={DESCRIPTION} />
      <span className="mt-6 block h-96 rounded-panel bg-wash" />
      <p className="sr-only">Loading</p>
    </div>
  );
}
