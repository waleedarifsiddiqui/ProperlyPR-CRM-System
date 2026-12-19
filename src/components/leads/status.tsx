import { STATUS_META } from "@/lib/statuses";
import type { LeadStatus } from "@/lib/status-values";

/** The status lamp: colour by outcome family, hatched for Do not call. Decorative. */
export function StatusLamp({ status, className = "" }: { status: LeadStatus; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-status={status}
      className={`lamp ${className}`}
      style={{ "--lamp": `var(${STATUS_META[status].colorVar})` } as React.CSSProperties}
    />
  );
}

/** Lamp plus label: how a status is shown everywhere (never colour alone). */
export function StatusTag({ status, className = "" }: { status: LeadStatus; className?: string }) {
  return (
    <span className={`inline-flex min-w-0 items-center gap-1.5 ${className}`} data-status-tag={status}>
      <StatusLamp status={status} />
      <span className="truncate">{STATUS_META[status].label}</span>
    </span>
  );
}

/** A small hatched marker for do-not-call leads. */
export function DoNotCallMark() {
  return (
    <span className="hatch inline-flex items-center rounded-chip px-1.5 py-0.5 text-2xs font-semibold text-stop">
      Do not call
    </span>
  );
}
