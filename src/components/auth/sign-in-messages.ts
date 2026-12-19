import { DOMAIN_REFUSED_MESSAGE } from "@/server/sign-in-policy";

/**
 * What /sign-in says for each `?error=` code. Our own codes come from
 * SIGN_IN_ERROR in src/server/auth-config.ts; anything else is an Auth.js
 * error code (AccessDenied, Configuration, OAuthCallbackError, ...).
 */
export function signInErrorMessage(code: string | string[] | undefined): string | null {
  const value = Array.isArray(code) ? code[0] : code;
  if (!value) return null;
  switch (value) {
    case "domain":
      return DOMAIN_REFUSED_MESSAGE;
    case "disabled":
      return "Your account has been disabled. Ask an admin if you need access again.";
    case "removed":
      return "Your account no longer exists in the CRM, so you were signed out. Ask an admin if you need access.";
    default:
      return "Sign-in didn't finish. Try again; if it keeps failing, tell an admin.";
  }
}
