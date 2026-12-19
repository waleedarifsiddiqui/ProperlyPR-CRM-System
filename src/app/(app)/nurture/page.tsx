import type { Metadata } from "next";
import { SectionPlaceholder } from "@/components/shell/section-placeholder";
import { getSection } from "@/components/shell/sections";

const section = getSection("nurture");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

export default function NurturePage() {
  return <SectionPlaceholder section={section} />;
}
