"use client";

import Link from "next/link";
import { useDeferredValue, useId, useState } from "react";
import {
  GUIDE_SECTION_LABEL,
  searchGuide,
  type GuidePageMeta,
  type GuideSearchEntry,
  type GuideSection,
} from "@/lib/guide";

interface Props {
  sections: { section: GuideSection; pages: GuidePageMeta[] }[];
  /** Built on the server from the pages this person may read, and nothing else. */
  index: GuideSearchEntry[];
}

/**
 * /help (unit 3.12, `docs/done/help.md` rules 2 and 4): the search box and
 * the list of pages by section. Typing filters the pages by title, summary
 * and text as you type, case-insensitively, and shows each match's title with
 * a piece of the page around the words found. With the box empty, every page
 * the person may read is listed under its section with its one-line summary.
 */
export function GuideIndex({ sections, index }: Props) {
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const searchId = useId();
  const trimmed = deferred.trim();
  const hits = trimmed ? searchGuide(index, trimmed) : [];

  return (
    <div className="mt-6">
      <form role="search" onSubmit={(e) => e.preventDefault()} className="max-w-xl" data-tour="help-search">
        <label htmlFor={searchId} className="block text-sm font-semibold">
          Search the guide
        </label>
        <input
          id={searchId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="For example: voicemail, import, meeting"
          autoComplete="off"
          className="mt-1.5 min-h-11 w-full rounded-chip border border-ruling bg-sheet px-3 text-base placeholder:text-copy focus:border-copy"
        />
      </form>

      <p role="status" className="mt-3 text-sm text-copy">
        {trimmed ? (hits.length === 0 ? `No pages mention "${trimmed}".` : `${hits.length} ${hits.length === 1 ? "page" : "pages"} found.`) : ""}
      </p>

      {trimmed ? (
        hits.length === 0 ? (
          <p className="mt-2 max-w-[65ch] leading-relaxed">
            Try a shorter word, or the name of a button or a screen, such as <span className="font-semibold">Today</span> or{" "}
            <span className="font-semibold">Review</span>.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
            {hits.map(({ entry, snippet, mark }) => (
              <li key={entry.href}>
                <Link href={entry.href} className="group block px-4 py-3.5 hover:bg-wash">
                  <span className="block font-semibold group-hover:underline group-hover:underline-offset-2">{entry.title}</span>
                  {sections.length > 1 ? (
                    <span className="mt-0.5 block text-sm text-copy">{GUIDE_SECTION_LABEL[entry.section]}</span>
                  ) : null}
                  <span className="mt-1 block text-[0.9375rem] leading-relaxed break-words text-copy">
                    {mark ? (
                      <>
                        {snippet.slice(0, mark.start)}
                        <mark className="rounded-chip bg-slip-wash px-0.5 text-carbon">{snippet.slice(mark.start, mark.end)}</mark>
                        {snippet.slice(mark.end)}
                      </>
                    ) : (
                      snippet
                    )}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )
      ) : (
        <div className="space-y-8" data-tour="help-pages">
          {sections.map(({ section, pages }) => (
            <section key={section} aria-labelledby={`${searchId}-${section}`}>
              <h2 id={`${searchId}-${section}`} className="text-xl font-bold">
                {GUIDE_SECTION_LABEL[section]}
              </h2>
              {section === "admins" ? (
                <p className="mt-1 max-w-[65ch] text-[0.9375rem] leading-relaxed text-copy">
                  Only admins see these pages. Everything under For reps applies to admins too.
                </p>
              ) : null}
              <ul className="mt-3 divide-y divide-ruling overflow-hidden rounded-panel bg-sheet">
                {pages.map((page) => (
                  <li key={page.href}>
                    <Link href={page.href} className="group block px-4 py-3.5 hover:bg-wash">
                      <span className="block font-semibold group-hover:underline group-hover:underline-offset-2">{page.title}</span>
                      <span className="mt-1 block text-[0.9375rem] leading-relaxed break-words text-copy">{page.summary}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
