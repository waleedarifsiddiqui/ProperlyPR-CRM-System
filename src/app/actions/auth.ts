"use server";

import { signIn, signOut } from "@/server/auth";
import { AUTH_STUB_PROVIDER_ID, isAuthStubEnabled } from "@/server/sign-in-policy";

/** "Continue with Google": sends the browser to Google's account picker. */
export async function signInWithGoogle(): Promise<void> {
  await signIn("google", { redirectTo: "/today" });
}

/**
 * End-to-end tests only: signs in as the typed address without Google. The
 * address still goes through the same properlypr.com Workspace check as a
 * Google sign-in. Refused unless E2E_AUTH_STUB=1 outside production.
 */
export async function signInWithTestStub(formData: FormData): Promise<void> {
  if (!isAuthStubEnabled()) {
    throw new Error("The test sign-in is not available.");
  }
  const email = formData.get("email");
  await signIn(AUTH_STUB_PROVIDER_ID, {
    email: typeof email === "string" ? email : "",
    redirectTo: "/today",
  });
}

export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: "/sign-in" });
}
