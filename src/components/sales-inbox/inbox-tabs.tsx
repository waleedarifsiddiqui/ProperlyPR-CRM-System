import Link from "next/link";
import type { InboxTab } from "@/lib/sales-inbox";

/**
 * The Sales inbox's two tabs (unit 5.1): the inbox, with this person's unread
 * count, and "Emails due" (done rule inbox-templates.md 3), with how many
 * follow-up emails are due today or overdue. Plain links (`?tab=due`), so the
 * tab is in the URL; switching tabs clears the other tab's filters.
 */
export function InboxTabs({ tab, unread, due }: { tab: InboxTab; unread: number; due: number }) {
  const base = "inline-flex min-h-10 items-center gap-2 rounded-chip px-3 text-sm font-semibold";
  const count = (active: boolean, n: number, label: string) => (
    <span
      className={`min-w-6 rounded-full px-1.5 text-center text-xs leading-5 font-bold ${
        active ? "bg-sheet text-carbon" : n ? "bg-carbon text-sheet" : "bg-wash text-copy"
      }`}
    >
      {n}
      <span className="sr-only"> {label}</span>
    </span>
  );
  return (
    <nav aria-label="Sales inbox" className="mt-5 inline-flex max-w-full flex-wrap gap-1 rounded-chip border border-ruling bg-sheet p-0.5" data-tour="inbox-tabs">
      <Link
        href="/sales-inbox"
        aria-current={tab === "inbox" ? "page" : undefined}
        data-inbox-tab="inbox"
        className={`${base} ${tab === "inbox" ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Inbox
        {count(tab === "inbox", unread, "unread")}
      </Link>
      <Link
        href="/sales-inbox?tab=due"
        aria-current={tab === "due" ? "page" : undefined}
        data-inbox-tab="due"
        className={`${base} ${tab === "due" ? "bg-carbon text-sheet" : "hover:bg-wash"}`}
      >
        Emails due
        {count(tab === "due", due, "due")}
      </Link>
    </nav>
  );
}
