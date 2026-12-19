import Link from "next/link";

/**
 * The wordmark: a small pink message-slip mark (the "now" colour) and the
 * name. Links to Today.
 */
export function Brand({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <Link
      href="/today"
      onNavigate={onNavigate}
      className="inline-flex min-h-11 items-center gap-2 rounded-chip text-base leading-none text-carbon"
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0">
        <rect x="2" y="3" width="16" height="14" rx="2.5" fill="var(--color-slip)" />
        <path d="M5.5 8h9M5.5 11h6" stroke="var(--color-sheet)" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <span className="font-bold tracking-tight">ProperlyPR</span>
      <span className="font-normal text-copy">CRM</span>
    </Link>
  );
}
