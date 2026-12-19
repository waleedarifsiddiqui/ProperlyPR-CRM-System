import type { Metadata } from "next";
import { SectionPlaceholder } from "@/components/shell/section-placeholder";
import { getSection } from "@/components/shell/sections";

const section = getSection("do-not-call");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

export default function DoNotCallPage() {
  return <SectionPlaceholder section={section} />;
}
