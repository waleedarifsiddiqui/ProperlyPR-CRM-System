import type { Metadata } from "next";
import { SectionPlaceholder } from "@/components/shell/section-placeholder";
import { getSection } from "@/components/shell/sections";

const section = getSection("sales-analytics");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

export default function SalesAnalyticsPage() {
  return <SectionPlaceholder section={section} />;
}
