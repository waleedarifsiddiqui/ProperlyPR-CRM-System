"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toScreenPath, type ScreenHelp, type ScreenHelpPage } from "@/lib/help-for-screen";
import { screenName } from "./screen-name";

/**
 * Help for this page (unit 3.34, `docs/done/help-for-this-page.md`).
 *
 * The **Help** button sits at the top right of the top bar, next to the bell,
 * on computer (icon and word) and phone (icon), on every page: it is in the
 * app layout's shell, so no page can leave it out (rule 1). Pressing it opens
 * a modal `<dialog>` on the right, titled with the screen's name ("Help:
 * Organizations"), over the page, which stays where it is; the X, Escape and
 * a tap on the backdrop close it (rule 2). The screen is the pathname at the
 * moment it opens; the list comes from GET /api/help, which picks the pages
 * from the guide's `screens` lines and the person's role on the server (rules
 * 4-6). Picking a page shows it in the panel through the same `GuideMarkdown`
 * as `/help` (rule 3), with Back to the list and Open the full page.
 *
 * The phone header and the desktop top bar each have one (as with the bell);
 * each closes if the window crosses the desktop width and hides it. The list
 * is asked for on every open, never kept between opens, so it always follows
 * who is signed in now (a role change or another person in the same tab).
 * Following any link in the panel, or the browser's Back, closes it.
 */

/** Tailwind's `lg` breakpoint, where the phone header gives way to the desktop top bar (as mobile-nav.tsx). */
const DESKTOP_QUERY = "(min-width: 64rem)";

/** The guide's markdown renderer, loaded only when a page is opened in the panel. */
const GuideMarkdown = dynamic(() => import("./guide-markdown").then((m) => m.GuideMarkdown), {
  loading: () => <p className="my-3 text-[0.9375rem] text-copy">Loading the page…</p>,
});
const preloadMarkdown = () => void import("./guide-markdown");

type Load =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; help: ScreenHelp };

const noSubscribe = () => () => {};

/** False in the server HTML and until this component has hydrated; then true (as the bell). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

export function HelpButton({ compact = false }: { compact?: boolean }) {
  const hydrated = useHydrated();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listScroll = useRef(0);
  const request = useRef(0);
  const titleId = useId();
  const [screen, setScreen] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [openHref, setOpenHref] = useState<string | null>(null);
  // Which row to give focus back to after "Back to the list".
  const [returnTo, setReturnTo] = useState<string | null>(null);

  const close = useCallback(() => dialogRef.current?.close(), []);

  const fetchHelp = useCallback(async (path: string) => {
    const id = ++request.current;
    setLoad({ state: "loading" });
    let next: Load;
    try {
      const response = await fetch(`/api/help?path=${encodeURIComponent(path)}`, { cache: "no-store" });
      if (response.ok) {
        const help = (await response.json()) as ScreenHelp;
        next = { state: "ready", help };
      } else if (response.status === 401) {
        next = { state: "error", message: "You're signed out. Reload the page to sign in again." };
      } else {
        next = { state: "error", message: "Couldn't load help for this screen. Try again." };
      }
    } catch {
      next = { state: "error", message: "Couldn't load help for this screen. Check your connection and try again." };
    }
    // A later open (or close) wins over this answer.
    if (id === request.current) setLoad(next);
  }, []);

  const openPanel = () => {
    const path = toScreenPath(window.location.pathname) ?? "/";
    setScreen(path);
    setOpenHref(null);
    setReturnTo(null);
    listScroll.current = 0;
    dialogRef.current?.showModal();
    preloadMarkdown();
    void fetchHelp(path);
  };

  // Close if this button is unmounted, or hidden because the window crossed the desktop width
  // (the phone header and the top bar each hide below or above it), as the bell does.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    return () => dialog?.close();
  }, []);
  useEffect(() => {
    const media = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => dialogRef.current?.close();
    media.addEventListener("change", onChange);
    // The browser's Back or Forward goes to another screen: this list is no longer about it.
    window.addEventListener("popstate", onChange);
    return () => {
      media.removeEventListener("change", onChange);
      window.removeEventListener("popstate", onChange);
    };
  }, []);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onClose = () => {
      request.current++;
      setScreen(null);
      setOpenHref(null);
    };
    dialog.addEventListener("close", onClose);
    return () => dialog.removeEventListener("close", onClose);
  }, []);

  // Opening a page: to its top, focus on its title. Back: the list where it was, focus on the row.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (openHref) {
      body.scrollTop = 0;
      headingRef.current?.focus();
    } else if (returnTo) {
      body.scrollTop = listScroll.current;
      body.querySelector<HTMLButtonElement>(`[data-help-page="${CSS.escape(returnTo)}"]`)?.focus();
    }
  }, [openHref, returnTo]);

  const showPage = (href: string) => {
    listScroll.current = bodyRef.current?.scrollTop ?? 0;
    setReturnTo(href);
    setOpenHref(href);
  };

  const help = load.state === "ready" ? load.help : null;
  const pages = help?.pages ?? [];
  const page = openHref ? (pages.find((p) => p.href === openHref) ?? null) : null;
  const name = screen ? screenName(screen) : "";

  return (
    <>
      <button
        type="button"
        onClick={openPanel}
        // Like Search and the bell: a tap before the shell has hydrated would be lost.
        disabled={!hydrated}
        aria-haspopup="dialog"
        aria-expanded={screen !== null}
        aria-label={compact ? "Help" : undefined}
        title="Help for this screen"
        data-help-button
        data-tour="help-button"
        className={
          compact
            ? "inline-flex size-11 shrink-0 items-center justify-center rounded-chip border border-ruling bg-sheet hover:bg-wash disabled:opacity-60"
            : "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:bg-wash disabled:opacity-60"
        }
      >
        <HelpIcon />
        {compact ? null : <span>Help</span>}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        onClick={(event) => {
          // A click on the backdrop lands on the <dialog> element itself.
          if (event.target === event.currentTarget) {
            close();
            return;
          }
          // Following a link (a screen, another page, the full page) leaves this screen: close first.
          const link = (event.target as Element).closest?.("a[href]");
          if (
            link instanceof HTMLAnchorElement &&
            link.target !== "_blank" &&
            !link.getAttribute("href")?.startsWith("#") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey
          ) {
            close();
          }
        }}
        className="fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-[min(30rem,calc(100vw-2.5rem))] max-w-none animate-sheet-in overflow-hidden bg-sheet p-0 text-carbon shadow-[-12px_0_40px_rgb(18_21_49/0.25)] open:flex open:flex-col motion-reduce:animate-none sm:rounded-l-panel"
        data-help-panel
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-ruling px-4 py-3">
          <h2 id={titleId} className="min-w-0 pt-2 text-lg leading-tight font-bold break-words" data-help-title>
            Help: {name}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close help"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-chip border border-ruling hover:bg-wash"
          >
            <CloseIcon />
          </button>
        </div>
        <div ref={bodyRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-3 pb-8">
          {screen === null ? null : load.state === "loading" ? (
            <p className="py-2 text-[0.9375rem] text-copy" aria-busy="true" data-help-loading>
              Finding the help pages for this screen…
            </p>
          ) : load.state === "error" ? (
            <div role="alert" className="py-2">
              <p className="text-[0.9375rem] font-semibold text-stop">{load.message}</p>
              <button
                type="button"
                onClick={() => void fetchHelp(screen)}
                className="mt-2 min-h-11 rounded-chip border border-ruling px-4 text-sm font-semibold hover:bg-wash"
              >
                Try again
              </button>
            </div>
          ) : !help ? null : page ? (
            <HelpArticle page={page} headingRef={headingRef} onBack={() => setOpenHref(null)} />
          ) : pages.length === 0 ? (
            <div className="py-2" data-help-empty>
              <p className="font-semibold">No help written for this screen yet</p>
              <p className="mt-1 text-[0.9375rem] leading-relaxed text-copy">
                The guide may still cover what you need. Search it by a word you see on the screen.
              </p>
              <Link
                href="/help"
                className="mt-3 inline-flex min-h-11 items-center rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet"
              >
                Search the guide on Help
              </Link>
            </div>
          ) : (
            <HelpList pages={pages} screen={screen} onOpen={showPage} />
          )}
        </div>
      </dialog>
    </>
  );
}

/**
 * The pages for the screen (rules 4 and 5), in the order the server sent:
 * the pages about this screen, then (under "Also about Settings", or "About
 * Organizations" on a lead's record) the pages about the section it is in.
 * Each run is in `/help` order, so an admin sees the reps pages and then the
 * admins pages, each marked "Admins".
 */
function HelpList({ pages, screen, onOpen }: { pages: ScreenHelpPage[]; screen: string; onOpen: (href: string) => void }) {
  const id = useId();
  const exact = pages.filter((p) => p.match === "exact");
  const parent = pages.filter((p) => p.match === "parent");
  const rootName = screenName(`/${screen.split("/")[1] ?? ""}`);
  return (
    <div data-help-list>
      {exact.length ? (
        <ul aria-label={`Help pages about ${screenName(screen)}`} data-help-run="exact">
          {exact.map((p) => (
            <HelpRow key={p.href} page={p} onOpen={onOpen} />
          ))}
        </ul>
      ) : null}
      {parent.length ? (
        <section aria-labelledby={`${id}-parent`} className={exact.length ? "mt-6" : ""} data-help-run="parent">
          <h3 id={`${id}-parent`} className="text-sm font-bold text-copy">
            {exact.length ? `Also about ${rootName}` : `About ${rootName}`}
          </h3>
          <ul className="mt-1">
            {parent.map((p) => (
              <HelpRow key={p.href} page={p} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function HelpRow({ page, onOpen }: { page: ScreenHelpPage; onOpen: (href: string) => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(page.href)}
        data-help-page={page.href}
        data-help-match={page.match}
        data-help-section={page.section}
        className="group -mx-2 block w-[calc(100%+1rem)] rounded-chip border-b border-ruling px-2 py-3 text-left hover:bg-wash"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="min-w-0 font-semibold break-words group-hover:underline group-hover:underline-offset-2">{page.title}</span>
          {page.section === "admins" ? <AdminsTag /> : null}
        </span>
        <span className="mt-0.5 block text-[0.9375rem] leading-relaxed break-words text-copy">{page.summary}</span>
      </button>
    </li>
  );
}

/** One page inside the panel (rule 3): the body exactly as `/help` renders it, with Back and Open the full page. */
function HelpArticle({
  page,
  headingRef,
  onBack,
}: {
  page: ScreenHelpPage;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  onBack: () => void;
}) {
  return (
    <article data-help-article={page.href}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 inline-flex min-h-11 items-center gap-1 rounded-chip px-2 text-sm font-semibold hover:bg-wash"
          data-help-back
        >
          <BackIcon />
          Back to the list
        </button>
        <Link href={page.href} className="inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-2" data-help-full>
          Open the full page
        </Link>
      </div>
      {page.section === "admins" ? (
        <p className="mt-2">
          <AdminsTag />
        </p>
      ) : null}
      {/* h2, as the panel's title: the page's own "## Steps" blocks render as h2 too (GuideMarkdown, shared with /help). */}
      <h2 ref={headingRef} tabIndex={-1} className="mt-2 text-xl leading-tight font-bold break-words focus:outline-none">
        {page.title}
      </h2>
      <div className="mt-1">
        <GuideMarkdown body={page.body} section={page.section} />
      </div>
      <p className="mt-6 border-t border-ruling pt-3">
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 inline-flex min-h-11 items-center gap-1 rounded-chip px-2 text-sm font-semibold hover:bg-wash"
        >
          <BackIcon />
          Back to the list
        </button>
      </p>
    </article>
  );
}

function AdminsTag() {
  return (
    <span className="inline-flex items-center rounded-full bg-carbon px-2 py-0.5 text-xs leading-none font-bold text-sheet" data-help-admins>
      Admins
    </span>
  );
}

function HelpIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="10" cy="10" r="7.25" />
      <path d="M7.9 7.9a2.15 2.15 0 1 1 3.05 1.95c-.6.28-.95.78-.95 1.42v.38" />
      <circle cx="10" cy="14.1" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M5 5l10 10M15 5L5 15" />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 5l-5 5 5 5" />
    </svg>
  );
}
