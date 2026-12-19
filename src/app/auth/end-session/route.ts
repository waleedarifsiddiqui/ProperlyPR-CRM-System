import { redirect } from "next/navigation";
import { getSessionState, signOut } from "@/server/auth";
import { endSessionTarget } from "@/server/sign-in-policy";

/**
 * GET /auth/end-session: where the gate sends a user whose account has been
 * disabled or removed. Server Components can't clear cookies, so this Route
 * Handler signs them out and shows the reason on /sign-in.
 *
 * It only signs out a session that really has lost access (see
 * `endSessionTarget`), so a link to this URL from elsewhere can't sign an
 * approved or pending user out.
 */
export async function GET() {
  const target = endSessionTarget(await getSessionState());
  if ("signOutTo" in target) return signOut({ redirectTo: target.signOutTo });
  return redirect(target.redirectTo);
}
