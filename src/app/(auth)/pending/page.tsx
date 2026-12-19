import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { ApprovalWatcher } from "@/components/auth/approval-watcher";
import { Avatar } from "@/components/auth/avatar";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { END_SESSION_PATH, getSessionState } from "@/server/auth";
import { decideAccess } from "@/server/sign-in-policy";

export const metadata: Metadata = {
  title: "Waiting for approval",
};

export default function PendingPage() {
  return (
    <div className="max-w-md">
      <h1 className="text-3xl leading-tight font-bold text-carbon">
        Waiting for approval
      </h1>
      <p className="mt-4 text-base leading-relaxed text-copy">
        An admin needs to approve your account before you can use the CRM. Ask one of the
        ProperlyPR admins to approve you, then check again.
      </p>
      <Suspense fallback={<p className="mt-8 text-sm text-copy">Checking your account…</p>}>
        <PendingAccount />
      </Suspense>
    </div>
  );
}

async function PendingAccount() {
  const state = await getSessionState();
  switch (decideAccess(state)) {
    case "sign-in":
      return redirect("/sign-in");
    case "end-session":
      return redirect(END_SESSION_PATH);
    case "allow":
      return redirect("/today");
  }
  const user = state.user!;

  return (
    <>
      <section aria-label="Signed in as" className="mt-8 rounded-panel bg-pad px-4 py-4">
        <p className="text-sm text-copy">Signed in as</p>
        <div className="mt-2 flex min-w-0 items-center gap-3">
          <Avatar name={user.name} email={user.email} image={user.image} />
          <div className="min-w-0">
            {user.name ? (
              <p className="truncate text-base font-semibold text-carbon">{user.name}</p>
            ) : null}
            <p className="text-base break-all text-carbon">{user.email}</p>
          </div>
        </div>
      </section>
      <ApprovalWatcher />
      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <Link
          href="/today"
          prefetch={false}
          className="flex min-h-11 items-center justify-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet hover:bg-focus"
        >
          Check again
        </Link>
        <SignOutButton />
      </div>
    </>
  );
}
