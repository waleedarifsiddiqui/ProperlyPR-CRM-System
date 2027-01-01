import Link from "next/link";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { resolveGuideLink, type GuideSection } from "@/lib/guide";

/**
 * Renders one Help page's markdown (unit 3.12) on the server. A small, safe
 * pipeline: react-markdown with GitHub tables and lists (remark-gfm), raw HTML
 * dropped (`skipHtml`; the loader already refuses pages that contain any),
 * react-markdown's default URL filter (no `javascript:` links), no images.
 * Links to app screens and to other guide pages become app links (next/link);
 * the few external links open in a new tab. Tables scroll inside their own
 * box so a phone never scrolls sideways; so do code blocks.
 */
export function GuideMarkdown({ body, section }: { body: string; section: GuideSection }) {
  const components: Components = {
    h2: ({ children }) => <h2 className="mt-7 mb-2 text-xl leading-tight font-bold">{children}</h2>,
    h3: ({ children }) => <h3 className="mt-5 mb-1.5 text-lg leading-snug font-bold">{children}</h3>,
    h4: ({ children }) => <h4 className="mt-4 mb-1 font-bold">{children}</h4>,
    p: ({ children }) => <p className="my-3 leading-relaxed">{children}</p>,
    ul: ({ children }) => <ul className="my-3 list-disc space-y-1.5 pl-6 leading-relaxed">{children}</ul>,
    ol: ({ children }) => <ol className="my-3 list-decimal space-y-1.5 pl-6 leading-relaxed">{children}</ol>,
    li: ({ children }) => <li className="pl-1 break-words [&>ol]:my-1.5 [&>ul]:my-1.5">{children}</li>,
    strong: ({ children }) => <strong className="font-bold">{children}</strong>,
    blockquote: ({ children }) => (
      <blockquote className="my-4 rounded-panel border border-ruling bg-wash px-4 py-1 text-[0.9375rem]">{children}</blockquote>
    ),
    pre: ({ children }) => (
      <pre className="my-4 max-w-full overflow-x-auto rounded-panel border border-ruling bg-wash p-3 text-[0.9375rem] [&>code]:bg-transparent [&>code]:p-0">
        {children}
      </pre>
    ),
    code: ({ children }) => <code className="rounded-chip bg-wash px-1 py-0.5 text-[0.9em] break-words">{children}</code>,
    hr: () => <hr className="my-6 border-ruling" />,
    table: ({ children }) => (
      <div className="my-4 max-w-full overflow-x-auto rounded-panel border border-ruling">
        <table className="w-full border-collapse text-left text-[0.9375rem]">{children}</table>
      </div>
    ),
    th: ({ children }) => <th className="border-b border-ruling bg-wash px-3 py-2 align-top font-semibold">{children}</th>,
    td: ({ children }) => <td className="border-b border-ruling px-3 py-2 align-top">{children}</td>,
    a: ({ href, children }) => {
      const target = href ? resolveGuideLink(href, section) : null;
      if (!target) return <>{children}</>;
      if (target.startsWith("https://") || target.startsWith("mailto:")) {
        return (
          <a href={target} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
            {children}
          </a>
        );
      }
      return (
        <Link href={target} className="font-semibold underline underline-offset-2 hover:text-copy">
          {children}
        </Link>
      );
    },
  };
  return (
    <div className="max-w-[68ch] text-base break-words">
      <Markdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={["img"]} components={components}>
        {body}
      </Markdown>
    </div>
  );
}
