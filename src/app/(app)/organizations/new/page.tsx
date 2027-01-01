import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AddOrganizationForm } from "@/components/organizations/add-organization-form";
import { PageBody, PageHeader } from "@/components/shell/page";
import { normalizePhone } from "@/lib/phone";
import { requireUser } from "@/server/auth";
import { getCallForNewOrganization } from "@/server/call-review";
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
 *
 * From a call on Review (unit 2.2): `?fromCall=<call id>` shows the call and
 * fills in its number; saving attaches the call to the new lead. Only for an
 * admin or the rep who made or took the call (src/server/call-review.ts);
 * otherwise the page says the call isn't available and the form is a plain
 * one.
 *
 * Unit 3.9: `?phone=<number>` (the dock's caller card, "Create lead from this
 * call" during an incoming call from a number no lead has) fills in the phone
 * of a plain form. Saving it gives the lead the number, so when JustCall's
 * webhook arrives the call matches the new lead by itself.
 */
export default function AddOrganizationPage({ searchParams }: PageProps<"/organizations/new">) {
  return (
    <PageBody>
      <Suspense fallback={<AddSkeleton />}>
        <AddContent searchParams={searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function AddContent({ searchParams }: Pick<PageProps<"/organizations/new">, "searchParams">) {
  const user = await requireUser();
  const params = await searchParams;
  const fromCall = Array.isArray(params.fromCall) ? params.fromCall[0] : params.fromCall;
  const phoneParam = Array.isArray(params.phone) ? params.phone[0] : params.phone;
  const phone = fromCall ? null : normalizePhone(phoneParam);
  const [team, call] = await Promise.all([listTeam(), fromCall ? getCallForNewOrganization(fromCall) : null]);
  return (
    <>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy">
        <Link href={fromCall ? "/review" : "/organizations"} className="underline-offset-2 hover:text-carbon hover:underline">
          {fromCall ? "Review" : "Organizations"}
        </Link>
      </nav>
      <PageHeader title="Add organization" description={DESCRIPTION} />
      {call?.state === "unavailable" ? (
        <p role="status" className="mt-4 rounded-panel border border-ruling bg-sheet px-4 py-3 text-[0.9375rem]">
          {call.message}
        </p>
      ) : null}
      <AddOrganizationForm
        userId={user.id}
        canAssign={canAssignReps(user)}
        team={team}
        fromCall={call?.state === "ready" ? { reason: call.reason, call: call.call } : null}
        phone={phone}
      />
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
