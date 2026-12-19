import { signOutAction } from "@/app/actions/auth";

/** A form so signing out works before JavaScript loads. */
export function SignOutButton({ className = "" }: { className?: string }) {
  return (
    <form action={signOutAction} className={className}>
      <button
        type="submit"
        className="min-h-11 w-full rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold text-carbon hover:border-copy"
      >
        Sign out
      </button>
    </form>
  );
}
