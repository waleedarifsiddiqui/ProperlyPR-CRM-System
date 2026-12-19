import Link from "next/link";
import { DNC_PHONE_REVIEW_HREF, OUTREACH_BLOCK_TEXT, type OutreachBlock } from "@/lib/outreach";

/**
 * Why the CRM won't contact this lead, above the record and in the slide-over
 * (unit 2.3c): the hatched "Do not call" banner (done rules 2 and 5), or
 * "Outreach paused" while its phone matches a do-not-call lead and the Review
 * item is open, with a link to Review. Screens that show it also leave out the
 * Call and Email links; the server refuses outreach either way
 * (src/server/outreach.ts).
 */
export function OutreachBanner({ block, className = "" }: { block: OutreachBlock | null; className?: string }) {
  if (!block) return null;
  const text = OUTREACH_BLOCK_TEXT[block];
  return (
    <div
      role="note"
      aria-label={block === "do_not_call" ? "Do not call" : "Outreach paused"}
      data-outreach-block={block}
      className={`hatch rounded-panel border border-stop px-4 py-3 ${className}`}
    >
      <p className="font-bold break-words text-stop">{text.title}</p>
      <p className="mt-1 text-sm leading-relaxed">
        {text.body}
        {block === "dnc_phone_review" ? (
          <>
            {" "}
            <Link href={DNC_PHONE_REVIEW_HREF} className="font-semibold underline underline-offset-2">
              Open Review
            </Link>
          </>
        ) : null}
      </p>
    </div>
  );
}
