import Link from "next/link";

/**
 * The wordmark: a small pink message-slip mark (the "now" colour) and the
 * name. Links to Today.
 */
export function Brand({ onNavigate, phoneHeader = false }: { onNavigate?: () => void; phoneHeader?: boolean }) {
  return (
    <Link
      href="/today"
      onNavigate={onNavigate}
      className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-chip text-base leading-none text-carbon"
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0">
        <rect x="2" y="3" width="16" height="14" rx="2.5" fill="var(--color-slip)" />
        <path d="M5.5 8h9M5.5 11h6" stroke="var(--color-sheet)" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      {/* Unit 3.32: in a phone header under 360 px "CRM" is left out, and the name truncates if it still doesn't
          fit, so Search, the bell and Menu keep their size and the page never scrolls sideways. Unit 3.34: the
          app's phone header also has Help, so there (`phoneHeader`) "CRM" is left out under 430 px and a 390 px
          phone shows "ProperlyPR" whole; everywhere else the 360 px rule stays. */}
      <span className="min-w-0 truncate py-0.5">
        <span className="font-bold tracking-tight">ProperlyPR</span>
        <span className={`ml-2 font-normal text-copy ${phoneHeader ? "max-[430px]:hidden" : "max-[360px]:hidden"}`}>CRM</span>
      </span>
    </Link>
  );
}
