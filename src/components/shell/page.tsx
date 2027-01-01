/**
 * Page frame shared by every section: the heading, one line on what the page
 * is for, and room for actions on the right (wrapping below on phones).
 */
export function PageHeader({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    // Unit 3.35: the first step of most screens' tours points at the page's header.
    <header className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between" data-tour="page-header">
      <div className="min-w-0">
        <h1 className="text-2xl leading-tight font-bold break-words sm:text-3xl">{title}</h1>
        {description ? <div className="mt-1.5 max-w-[65ch] text-base leading-relaxed text-copy">{description}</div> : null}
        {children}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/** Width and padding for page content. */
/**
 * `wide`: up to 100rem, for tables. `"full"`: the whole width (the pipeline
 * board, whose columns share whatever room there is; unit 1.2c).
 */
export function PageBody({ children, wide = false }: { children: React.ReactNode; wide?: boolean | "full" }) {
  const max = wide === "full" ? "max-w-none" : wide ? "max-w-[100rem]" : "max-w-6xl";
  return <div className={`mx-auto w-full px-4 py-5 sm:px-6 sm:py-7 ${max}`}>{children}</div>;
}

/** Loading state for a whole page: the shape of a header and a list. */
export function PageSkeleton() {
  return (
    <PageBody>
      <div aria-busy="true">
        <span className="block h-9 w-48 max-w-full rounded-chip bg-wash" />
        <span className="mt-3 block h-4 w-80 max-w-full rounded-chip bg-wash" />
        <ListSkeleton />
        <p className="sr-only">Loading</p>
      </div>
    </PageBody>
  );
}

export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="mt-6 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-4">
          <span className="size-2.5 rounded-full bg-wash" />
          <span className="h-4 flex-1 rounded-chip bg-wash" style={{ maxWidth: `${60 - i * 5}%` }} />
          <span className="hidden h-4 w-24 rounded-chip bg-wash sm:block" />
        </div>
      ))}
    </div>
  );
}
