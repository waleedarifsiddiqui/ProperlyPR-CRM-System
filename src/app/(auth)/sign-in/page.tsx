import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { signInWithGoogle, signInWithTestStub } from "@/app/actions/auth";
import { signInErrorMessage } from "@/components/auth/sign-in-messages";
import { END_SESSION_PATH, getSessionState } from "@/server/auth";
import { decideAccess, isAuthStubEnabled } from "@/server/sign-in-policy";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to the ProperlyPR CRM with your properlypr.com Google Workspace account.",
};

export default function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  return (
    <div className="max-w-md">
      <h1 className="text-3xl leading-tight font-bold text-carbon">
        Sign in
      </h1>
      <p className="mt-4 text-base leading-relaxed text-copy">
        Use your properlypr.com Google Workspace account. The first time you sign in, an admin
        approves your account before you can open the CRM.
      </p>

      <Suspense fallback={null}>
        <SignInError searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={null}>
        <RedirectIfSignedIn />
      </Suspense>

      <form action={signInWithGoogle} className="mt-8">
        <button
          type="submit"
          className="flex min-h-12 w-full items-center justify-center gap-3 rounded-chip bg-carbon px-5 text-base font-semibold text-sheet hover:bg-focus"
        >
          <GoogleMark />
          Continue with Google
        </button>
      </form>

      {isAuthStubEnabled() ? <TestStubForm /> : null}
    </div>
  );
}

async function SignInError({ searchParams }: Pick<PageProps<"/sign-in">, "searchParams">) {
  const { error } = await searchParams;
  const message = signInErrorMessage(error);
  if (!message) return null;
  return (
    <p
      role="alert"
      className="mt-6 rounded-panel border border-stop bg-stop-wash py-3 pr-4 pl-4 text-base leading-relaxed font-semibold text-carbon"
    >
      {message}
    </p>
  );
}

/**
 * Someone already signed in doesn't need this page. A leftover session of a
 * disabled or removed account is cleared (by /auth/end-session, which signs
 * it out and comes back here with the reason), so the next sign-in starts
 * clean.
 */
async function RedirectIfSignedIn() {
  const decision = decideAccess(await getSessionState());
  if (decision === "allow") redirect("/today");
  if (decision === "pending") redirect("/pending");
  if (decision === "end-session") redirect(END_SESSION_PATH);
  return null;
}

/**
 * Only rendered when E2E_AUTH_STUB=1 outside production (Playwright's test
 * server). Signs in as any address, through the same domain check as Google.
 */
function TestStubForm() {
  return (
    <form
      action={signInWithTestStub}
      aria-label="Test sign-in"
      className="mt-10 rounded-panel border border-dashed border-copy p-4"
    >
      <p className="text-sm font-semibold text-carbon">Test sign-in (end-to-end tests only)</p>
      <label htmlFor="stub-email" className="mt-3 block text-sm text-copy">
        Email
      </label>
      <input
        id="stub-email"
        name="email"
        type="email"
        required
        autoComplete="off"
        className="mt-1 block min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base text-carbon"
      />
      <button
        type="submit"
        className="mt-3 min-h-11 w-full rounded-chip border border-ruling px-4 text-sm font-semibold text-carbon hover:border-copy"
      >
        Sign in as this address
      </button>
    </form>
  );
}

/** Google's "G", in one colour so it sits on the ink button. */
function GoogleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0" fill="currentColor">
      <path d="M21.35 11.1H12v2.98h5.35c-.23 1.4-1.66 4.1-5.35 4.1-3.22 0-5.85-2.67-5.85-5.96S8.78 6.26 12 6.26c1.83 0 3.06.78 3.76 1.45l2.56-2.47C16.67 3.7 14.54 2.75 12 2.75 6.89 2.75 2.75 6.89 2.75 12S6.89 21.25 12 21.25c5.34 0 8.88-3.75 8.88-9.04 0-.61-.07-1.07-.15-1.53z" />
    </svg>
  );
}
