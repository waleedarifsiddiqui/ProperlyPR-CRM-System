import { sourceText } from "@/lib/lead-source";
import type { LeadDetail } from "@/lib/lead-types";

/**
 * Where the lead came from (unit 4.3b; done rules lead-source.md 3 and 4), on
 * the record and the slide-over: "CSV: organizations.csv", "Referral: Jane
 * Doe", "Added by hand", "Unknown". Read-only here; an admin corrects it in
 * Edit details on the record (the server refuses anyone else).
 */
export function LeadSourceValue({
  lead,
  className = "",
}: {
  lead: Pick<LeadDetail, "source" | "sourceDetail"> & Partial<Pick<LeadDetail, "sourceDetailOf">>;
  className?: string;
}) {
  // A live update may have changed the source since the detail was read: then the detail is left out until the reload.
  const detail = lead.sourceDetailOf === undefined || lead.sourceDetailOf === lead.source ? lead.sourceDetail : null;
  return (
    <span className={`break-words ${lead.source === "unknown" ? "text-copy" : ""} ${className}`} data-lead-source={lead.source}>
      {sourceText(lead.source, detail)}
    </span>
  );
}
