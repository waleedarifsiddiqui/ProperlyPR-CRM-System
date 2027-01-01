import { Suspense } from "react";
import { AccountArea, AccountAreaFallback } from "@/components/auth/account-area";
import { ApprovedOnly } from "@/components/auth/approved-only";
import { AdminSectionLinks } from "@/components/shell/admin-section-links";
import { HelpButton } from "@/components/help/help-button";
import { Brand } from "@/components/shell/brand";
import { MobileNav } from "@/components/shell/mobile-nav";
import { NotificationBell } from "@/components/shell/notification-bell";
import { PageSkeleton } from "@/components/shell/page";
import { SectionNav } from "@/components/shell/section-nav";
import { DesktopTopBar, EasternClock, LiveSignal, SearchButton } from "@/components/shell/top-bar";
import { TourHost } from "@/components/tours/tour-host";
import { ToursCheck } from "@/components/tours/tours-check";
import { WorkspaceProvider } from "@/components/workspace/workspace-provider";
import { areTestRoutesEnabled } from "@/server/test-routes";

/**
 * Shell for every signed-in section: a sidebar and a top bar (search, live
 * signal, Eastern clock) on desktop (lg and up); on phones and tablets a top
 * bar with Search and a "Menu" drawer. WorkspaceProvider adds live updates,
 * the lead slide-over, the command palette, toasts, keyboard shortcuts and
 * the always-on dock for calling and email (units 2.6b, 2.10 and 2.14; the
 * e2e tests' fake dialer only where the test-only routes are on, never in a
 * production build).
 *
 * Sign-in gate: only approved users see the page content. Signed-out visitors
 * are sent to /sign-in (by src/proxy.ts when they have no session cookie at
 * all, otherwise by ApprovedOnly), pending users to /pending, and disabled
 * users are signed out. The session is read inside <Suspense> boundaries so
 * the static parts of the shell still prerender (Cache Components).
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  const account = (
    <Suspense fallback={<AccountAreaFallback />}>
      <AccountArea />
    </Suspense>
  );
  // Unit 6.3: admin-only sections (the Audit log), decided on the server from the session.
  const adminLinks = (
    <Suspense fallback={null}>
      <AdminSectionLinks />
    </Suspense>
  );

  return (
    <WorkspaceProvider testDialer={areTestRoutesEnabled()}>
      <div className="min-h-dvh lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
        <a
          href="#main"
          className="sr-only z-50 rounded-chip bg-carbon px-4 py-3 text-sm font-semibold text-sheet focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        >
          Skip to content
        </a>

        <aside className="hidden bg-sheet lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:border-r lg:border-ruling">
          <div className="px-4 pt-3 pb-3">
            <Brand />
          </div>
          {/* The section list scrolls on short screens; the account stays in view. */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            <SectionNav adminLinks={adminLinks} />
          </div>
          <div className="shrink-0">{account}</div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <header className="sticky top-0 z-20 border-b border-ruling bg-sheet lg:hidden">
            <div className="flex items-center justify-between gap-2 px-3 py-1.5">
              <Brand phoneHeader />
              <div className="flex shrink-0 items-center gap-2">
                <SearchButton compact />
                {/* Unit 3.34: Help for this screen, next to the bell, as in the desktop top bar. */}
                <HelpButton compact />
                {/* Unit 3.1b: the same bell as the desktop top bar, with the same live number. */}
                <NotificationBell />
                <MobileNav account={account} adminLinks={adminLinks} />
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-ruling px-3 py-1">
              <LiveSignal />
              <EasternClock />
            </div>
          </header>
          <DesktopTopBar />
          {/* Room at the bottom so the dock's pills (unit 2.14, bottom right on every page) never cover the last controls. */}
          <main id="main" tabIndex={-1} className="min-w-0 flex-1 pb-16 focus:outline-none">
            <Suspense fallback={<PageSkeleton />}>
              <ApprovedOnly>{children}</ApprovedOnly>
            </Suspense>
          </main>
        </div>
      </div>
      {/* Unit 3.35: the first-run tour of the screen on show, for signed-in people (it asks /api/tours). */}
      <Suspense fallback={null}>
        <TourHost />
      </Suspense>
      {/* Unit 3.35 (first-run-tours.md 8): renders nothing; checks every tour while the build prerenders the shell. */}
      <ToursCheck />
    </WorkspaceProvider>
  );
}
