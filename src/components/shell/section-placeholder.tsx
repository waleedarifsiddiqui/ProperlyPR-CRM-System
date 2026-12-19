import Link from "next/link";
import { PageBody, PageHeader } from "./page";
import type { Section } from "./sections";

const PHASE_NAMES = {
  1: "Foundation",
  2: "JustCall",
  3: "Reporting",
  4: "Messaging",
} as const;

function plannedFor(phase: Section["phase"]): string {
  if (phase === null) return "It is planned for a later phase of the roadmap.";
  return `It is planned for phase ${phase} of the roadmap (${PHASE_NAMES[phase]}).`;
}

/** Stand-in for a section that has not been built yet: what it will do, and where to work meanwhile. */
export function SectionPlaceholder({ section }: { section: Section }) {
  return (
    <PageBody>
      <PageHeader title={section.label} description={section.description} />
      <div className="mt-8 max-w-[65ch] rounded-panel border border-dashed border-ruling bg-sheet px-5 py-6">
        <p className="text-base font-semibold">Not built yet</p>
        <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
          {plannedFor(section.phase)} Until then, work your leads from{" "}
          <Link href="/today" className="font-semibold text-carbon underline underline-offset-2">
            Today
          </Link>{" "}
          or{" "}
          <Link href="/organizations" className="font-semibold text-carbon underline underline-offset-2">
            Organizations
          </Link>
          .
        </p>
      </div>
    </PageBody>
  );
}
