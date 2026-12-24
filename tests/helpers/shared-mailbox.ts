import type { Database } from "@/db/client";
import { users } from "@/db/schema";
import { SHARED_SENDER_EMAIL } from "@/lib/shared-sender";
import type { CurrentUser } from "@/server/auth";
import { finishGmailConnect, startGmailConnect } from "@/server/gmail-connect";
import type { FakeGoogle } from "./fake-google";
import { userByEmail } from "./session";

/**
 * Unit 2.15: the shared mailbox in server-function tests. hunza.k@properlypr.com
 * is an approved admin in production; the seed doesn't have that address, so
 * tests add it.
 */
export async function sharedSenderUser(db: Database, role: "admin" | "rep" = "admin"): Promise<CurrentUser> {
  await db
    .insert(users)
    .values({ email: SHARED_SENDER_EMAIL, name: "Hunza K", role, status: "approved" })
    .onConflictDoNothing({ target: users.email });
  return userByEmail(db, SHARED_SENDER_EMAIL);
}

/**
 * The connect trip as the browser would make it, for `user` (normally
 * hunza.k), with Google's consent given by `as` (default: the user's own
 * account). Returns the result.
 */
export async function connectSharedMailbox(
  db: Database,
  google: FakeGoogle,
  user: CurrentUser,
  consent: Parameters<FakeGoogle["consent"]>[1] & { as?: string; database?: Database } = {},
) {
  const started = startGmailConnect(user, { returnTo: "/organizations", baseUrl: "https://crm.example.com" }, { client: google });
  if (!started.ok) return { redirectTo: started.redirectTo, result: started.result };
  const state = new URL(started.url).searchParams.get("state")!;
  const code = google.consent(consent.as ?? user.email, consent);
  return finishGmailConnect(
    { user, sealed: started.cookie, query: new URLSearchParams({ state, code, scope: "x" }) },
    { client: google, db: consent.database ?? db },
  );
}
