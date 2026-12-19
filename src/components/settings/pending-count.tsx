"use client";

import { usePendingUsers } from "@/components/workspace/live";

/** "2 waiting": the live number of people waiting for approval (admins). */
export function PendingCount({ initial }: { initial: number }) {
  const count = usePendingUsers(initial) ?? 0;
  if (count <= 0) return <span className="text-sm text-copy">Nobody waiting</span>;
  return (
    <span
      data-pending-count={count}
      className="inline-flex shrink-0 items-center rounded-full bg-carbon px-2.5 text-sm leading-6 font-bold text-sheet"
    >
      {count} waiting
    </span>
  );
}
