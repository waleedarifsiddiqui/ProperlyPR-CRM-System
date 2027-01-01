import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { GuideMarkdown } from "@/components/help/guide-markdown";
import { PageBody } from "@/components/shell/page";
import { SECTIONS } from "@/components/shell/sections";
import { GUIDE_SECTION_LABEL } from "@/lib/guide";
import { getGuidePageFor, guideRouteParams } from "@/server/guide";

// One title for every page: a title taken from the page would tell a rep
// the name of an admin page they can't open (help.md rule 2).
export const metadata: Metadata = {
  title: "Help",
};

/**
 * Every page is known at build time, so the build reads and checks the whole
 * guide folder here (src/server/guide.ts). Other values still reach the page
 * and get the not-found below.
 */
export async function generateStaticParams() {
  return guideRouteParams();
}

/**
 * One Help page (unit 3.12): `/help/<section>/<slug>`. Whether the signed-in
 * person may read it is decided on the server (`getGuidePageFor`); a rep
 * opening an admin page's address gets the same not-found as for a page that
 * doesn't exist.
 */
export default function HelpArticlePage({ params }: PageProps<"/help/[section]/[slug]">) {
  return (
    <PageBody>
      <Suspense fallback={<ArticleSkeleton />}>
        <Article params={params} />
      </Suspense>
    </PageBody>
  );
}

async function Article({ params }: Pick<PageProps<"/help/[section]/[slug]">, "params">) {
  const { section, slug } = await params;
  const page = await getGuidePageFor(section, slug);
  if (!page) notFound();

  return (
    <article>
      <nav aria-label="Breadcrumb" className="mb-2 text-sm text-copy">
        <Link href="/help" className="underline-offset-2 hover:text-carbon hover:underline">
          Help
        </Link>
        <span aria-hidden="true"> / </span>
        <span>{GUIDE_SECTION_LABEL[page.section]}</span>
      </nav>
      <h1 className="max-w-[68ch] text-2xl leading-tight font-bold break-words sm:text-3xl">{page.title}</h1>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-sm text-copy">Open in the CRM:</span>
        {page.screens.map((screen) => (
          <Link
            key={screen}
            href={screen}
            className="inline-flex min-h-9 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            {screenLabel(screen)}
          </Link>
        ))}
      </div>
      <div className="mt-4">
        <GuideMarkdown body={page.body} section={page.section} />
      </div>
      <p className="mt-8 border-t border-ruling pt-4 text-sm">
        <Link href="/help" className="font-semibold underline underline-offset-2">
          All help pages
        </Link>
      </p>
    </article>
  );
}

/** The name of a screen as the navigation shows it, e.g. `/settings/users` → "Settings: Users". */
const SUB_SCREENS: Record<string, string> = {
  "/settings/users": "Settings: Users",
  "/settings/justcall": "Settings: JustCall",
  "/settings/instantly": "Settings: Instantly",
  "/settings/n8n": "Settings: N8N",
  "/settings/calls-and-emails": "Settings: My calls and emails",
  "/settings/outreach-removals": "Settings: Leaving outreach",
  "/organizations/import": "Import organizations",
  "/organizations/new": "Add organization",
};

function screenLabel(path: string): string {
  const bare = path.split(/[?#]/)[0];
  if (SUB_SCREENS[bare]) return SUB_SCREENS[bare];
  const section = SECTIONS.find((s) => s.href === bare);
  if (section) return section.label;
  if (bare === "/help") return "Help";
  return bare;
}

function ArticleSkeleton() {
  return (
    <div aria-busy="true">
      <span className="block h-4 w-32 rounded-chip bg-wash" />
      <span className="mt-3 block h-9 w-96 max-w-full rounded-chip bg-wash" />
      <span className="mt-6 block h-4 w-full max-w-xl rounded-chip bg-wash" />
      <span className="mt-3 block h-4 w-full max-w-lg rounded-chip bg-wash" />
      <span className="mt-3 block h-4 w-full max-w-md rounded-chip bg-wash" />
      <p className="sr-only">Loading</p>
    </div>
  );
}
