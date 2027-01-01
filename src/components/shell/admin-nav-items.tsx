"use client";

import { usePathname } from "next/navigation";
import { ADMIN_SECTIONS, isBuilt, isInSection } from "./sections";
import { SectionLink } from "./section-nav";

/**
 * Unit 6.3: the admin-only sections (the Audit log) at the foot of the
 * section list. Rendered only for admins, by `AdminSectionLinks` on the
 * server; a rep's page never contains the link.
 */
export function AdminNavItems() {
  const pathname = usePathname();
  return (
    <>
      {ADMIN_SECTIONS.map((section) => (
        <li key={section.slug} className="relative" data-admin-section={section.slug}>
          <SectionLink
            href={section.href}
            label={section.label}
            active={pathname !== null && isInSection(pathname, section)}
            built={isBuilt(section)}
          />
        </li>
      ))}
    </>
  );
}
