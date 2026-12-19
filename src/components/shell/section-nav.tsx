"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useId } from "react";
import { usePendingUsers } from "@/components/workspace/live";
import { isInSection, SECTIONS } from "./sections";

interface NavListProps {
  /** Current pathname, or null while it is not known yet. */
  pathname: string | null;
  onNavigate?: () => void;
}

function NavList({ pathname, onNavigate }: NavListProps) {
  // Admins only: people waiting for approval, live over /api/events.
  const pending = usePendingUsers();
  const badgeId = useId();
  return (
    <ul className="px-2 pb-3">
      {SECTIONS.map((section, index) => {
        const active = pathname !== null && isInSection(pathname, section);
        const startsGroup = index > 0 && SECTIONS[index - 1].group !== section.group;
        const badge = section.slug === "settings" && pending ? pending : null;
        return (
          <li
            key={section.slug}
            className={["relative", startsGroup ? "mt-3 border-t border-ruling pt-3" : ""].join(" ")}
          >
            <Link
              href={section.href}
              onNavigate={onNavigate}
              aria-current={active ? "page" : undefined}
              aria-describedby={badge ? badgeId : undefined}
              className={[
                "flex min-h-10 items-center rounded-chip px-3 py-2 text-[0.9375rem] leading-snug",
                badge ? "pr-12" : "",
                active
                  ? "bg-carbon font-semibold text-sheet"
                  : section.phase === 1 || section.slug === "today"
                    ? "text-carbon hover:bg-wash"
                    : "text-copy hover:bg-wash hover:text-carbon",
              ].join(" ")}
            >
              <span className="min-w-0 break-words">{section.label}</span>
            </Link>
            {badge ? (
              // Outside the link so its name stays "Settings"; tied to it with
              // aria-describedby. Clicks fall through to the link.
              <span
                id={badgeId}
                data-pending-badge={badge}
                className={[
                  "pointer-events-none absolute right-3 bottom-2.5 inline-flex min-w-6 items-center justify-center rounded-full px-1.5 text-xs leading-5 font-bold",
                  active ? "bg-sheet text-carbon" : "bg-carbon text-sheet",
                ].join(" ")}
              >
                {badge}
                <span className="sr-only"> {badge === 1 ? "person" : "people"} waiting for approval</span>
              </span>
            ) : null}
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
