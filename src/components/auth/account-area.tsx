import { ThemeToggle } from "@/components/shell/theme-toggle";
import { RecentOwner } from "@/components/workspace/recent";
import { requireUser } from "@/server/auth";
import { Avatar } from "./avatar";
import { SignOutButton } from "./sign-out-button";

const ROLE_LABEL = { admin: "Admin", rep: "Rep" } as const;

/**
 * Who is signed in, the appearance (dark mode) choice and a sign-out button.
 * Shown at the foot of the desktop sidebar and of the phone navigation
 * drawer. Reads the session, so render it inside <Suspense> with
 * <AccountAreaFallback /> as the fallback.
 */
export async function AccountArea() {
  const user = await requireUser();
  return (
    <section aria-label="Account" className="border-t border-ruling px-4 pt-4 pb-5">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={user.name} email={user.email} image={user.image} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[0.9375rem] leading-snug font-semibold">
            {user.name ?? user.email.split("@")[0]}
          </p>
          <p className="truncate text-sm leading-snug text-copy">{user.email}</p>
          <p className="text-sm leading-snug">
            <span className="sr-only">Role: </span>
            {ROLE_LABEL[user.role]}
          </p>
        </div>
      </div>
      <ThemeToggle />
      <SignOutButton className="mt-3" />
      <RecentOwner userId={user.id} />
    </section>
  );
}

/** Same footprint as AccountArea, so the sidebar doesn't jump when it loads. */
export function AccountAreaFallback() {
  return (
    <div aria-hidden="true" className="border-t border-ruling px-4 pt-4 pb-5">
      <div className="flex items-center gap-3">
        <span className="size-10 shrink-0 rounded-full bg-wash" />
        <div className="flex-1 space-y-2">
          <span className="block h-3 w-2/3 rounded-chip bg-wash" />
          <span className="block h-3 w-full rounded-chip bg-wash" />
        </div>
      </div>
      <span className="mt-4 block h-[4.5rem] rounded-chip bg-wash" />
      <span className="mt-3 block min-h-11 rounded-chip bg-wash" />
    </div>
  );
}
