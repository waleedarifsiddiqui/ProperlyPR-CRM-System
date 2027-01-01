"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, Suspense, useContext, useId } from "react";
import { usePendingUsers } from "@/components/workspace/live";
import { isBuilt, isInSection, SECTIONS } from "./sections";
import { useTodayOverdue } from "./use-today-overdue";

interface NavListProps {
  /** Current pathname, or null while it is not known yet. */
  pathname: string | null;
  onNavigate?: () => void;
  /** Unit 6.3: admin-only items (`AdminSectionLinks`), rendered after the rest. */
  adminLinks?: React.ReactNode;
}

/** Unit 6.3: the drawer's "close on navigate", for the admin-only items rendered from the server. */
const NavigateContext = createContext<(() => void) | undefined>(undefined);

export function useNavNavigate(): (() => void) | undefined {
  return useContext(NavigateContext);
}

/** One section's link, styled like the list's (used for the admin-only items, `AdminNavItems`). */
export function SectionLink({ href, label, active, built }: { href: string; label: string; active: boolean; built: boolean }) {
  const onNavigate = useNavNavigate();
  return (
    <Link
      href={href}
      onNavigate={onNavigate}
      aria-current={active ? "page" : undefined}
      className={[
        "flex min-h-10 items-center rounded-chip px-3 py-2 text-[0.9375rem] leading-snug",
        active ? "bg-carbon font-semibold text-sheet" : built ? "text-carbon hover:bg-wash" : "text-copy hover:bg-wash hover:text-carbon",
      ].join(" ")}
    >
      <span className="min-w-0 break-words">{label}</span>
    </Link>
  );
}

function NavList({ pathname, onNavigate, adminLinks }: NavListProps) {
  // Admins only: people waiting for approval, live over /api/events.
  const pending = usePendingUsers();
  // Run 4 R09 (today-sections.md 2): the person's own overdue work, live, on Today.
  const overdue = useTodayOverdue();
  const badgeId = useId();
  const helpActive = pathname !== null && (pathname === HELP_HREF || pathname.startsWith(`${HELP_HREF}/`));
  return (
    <ul className="px-2 pb-3">
      {SECTIONS.map((section, index) => {
        const active = pathname !== null && isInSection(pathname, section);
        const startsGroup = index > 0 && SECTIONS[index - 1].group !== section.group;
        const badge =
          section.slug === "settings" && pending ? pending : section.slug === "today" && overdue ? overdue : null;
        const badgeFor = section.slug === "today" ? "today" : "settings";
        return (
          <li
            key={section.slug}
            className={["relative", startsGroup ? "mt-3 border-t border-ruling pt-3" : ""].join(" ")}
          >
            <Link
              href={section.href}
              onNavigate={onNavigate}
              aria-current={active ? "page" : undefined}
              aria-describedby={badge ? `${badgeId}-${badgeFor}` : undefined}
              className={[
                "flex min-h-10 items-center rounded-chip px-3 py-2 text-[0.9375rem] leading-snug",
                badge ? "pr-12" : "",
                active
                  ? "bg-carbon font-semibold text-sheet"
                  : isBuilt(section)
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
                id={`${badgeId}-${badgeFor}`}
                data-pending-badge={badgeFor === "settings" ? badge : undefined}
                data-today-overdue={badgeFor === "today" ? badge : undefined}
                className={[
                  "pointer-events-none absolute right-3 bottom-2.5 inline-flex min-w-6 items-center justify-center rounded-full px-1.5 text-xs leading-5 font-bold",
                  badgeFor === "today"
                    ? active
                      ? "bg-sheet text-stop"
                      : "bg-stop text-sheet"
                    : active
                      ? "bg-sheet text-carbon"
                      : "bg-carbon text-sheet",
                ].join(" ")}
              >
                {badge}
                <span className="sr-only">
                  {" "}
                  {badgeFor === "today" ? "overdue" : badge === 1 ? "person waiting for approval" : "people waiting for approval"}
                </span>
              </span>
            ) : null}
          </li>
        );
      })}
      {adminLinks}
      {/* Unit 3.12 (help.md rule 1): Help, after the sections, in the sidebar and the phone menu alike. */}
      <li className="mt-3 border-t border-ruling pt-3">
        <Link
          href={HELP_HREF}
          onNavigate={onNavigate}
          aria-current={helpActive ? "page" : undefined}
          className={[
            "flex min-h-10 items-center rounded-chip px-3 py-2 text-[0.9375rem] leading-snug",
            helpActive ? "bg-carbon font-semibold text-sheet" : "text-carbon hover:bg-wash",
          ].join(" ")}
        >
          Help
        </Link>
      </li>
    </ul>
  );
}

const HELP_HREF = "/help";

function ActiveNavList({ onNavigate, adminLinks }: { onNavigate?: () => void; adminLinks?: React.ReactNode }) {
  return <NavList pathname={usePathname()} onNavigate={onNavigate} adminLinks={adminLinks} />;
}

/**
 * The list of sections with the current one marked. Reading the pathname can
 * suspend on routes with dynamic params (Cache Components), so the list
 * renders without a current section until the pathname is known. Sections
 * planned for later phases are shown in the quieter text colour.
 */
export function SectionNav({ onNavigate, adminLinks }: { onNavigate?: () => void; adminLinks?: React.ReactNode }) {
  return (
    <nav aria-label="Sections">
      <NavigateContext value={onNavigate}>
        <Suspense fallback={<NavList pathname={null} onNavigate={onNavigate} adminLinks={adminLinks} />}>
          <ActiveNavList onNavigate={onNavigate} adminLinks={adminLinks} />
        </Suspense>
      </NavigateContext>
    </nav>
  );
}
