"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { isInSection, SECTIONS } from "./sections";

interface NavListProps {
  /** Current pathname, or null while it is not known yet. */
  pathname: string | null;
  onNavigate?: () => void;
}

function NavList({ pathname, onNavigate }: NavListProps) {
  return (
    <ul className="px-2 pb-3">
      {SECTIONS.map((section, index) => {
        const active = pathname !== null && isInSection(pathname, section);
        const startsGroup = index > 0 && SECTIONS[index - 1].group !== section.group;
        return (
          <li key={section.slug} className={startsGroup ? "mt-3 border-t border-ruling pt-3" : ""}>
            <Link
              href={section.href}
              onNavigate={onNavigate}
              aria-current={active ? "page" : undefined}
              className={[
                "flex min-h-10 items-center rounded-chip px-3 py-2 text-[0.9375rem] leading-snug",
                active
                  ? "bg-carbon font-semibold text-sheet"
                  : section.phase === 1 || section.slug === "today"
                    ? "text-carbon hover:bg-wash"
                    : "text-copy hover:bg-wash hover:text-carbon",
              ].join(" ")}
            >
              <span className="min-w-0 break-words">{section.label}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function ActiveNavList({ onNavigate }: { onNavigate?: () => void }) {
  return <NavList pathname={usePathname()} onNavigate={onNavigate} />;
}

/**
 * The list of sections with the current one marked. Reading the pathname can
 * suspend on routes with dynamic params (Cache Components), so the list
 * renders without a current section until the pathname is known. Sections
 * planned for later phases are shown in the quieter text colour.
 */
export function SectionNav({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav aria-label="Sections">
      <Suspense fallback={<NavList pathname={null} onNavigate={onNavigate} />}>
        <ActiveNavList onNavigate={onNavigate} />
      </Suspense>
    </nav>
  );
}
