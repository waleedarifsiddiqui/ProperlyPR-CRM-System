import { Brand } from "@/components/shell/brand";

/**
 * Frame for the pages people see before they are let in: /sign-in and
 * /pending. One left-aligned column on phones; on wide screens the column sits
 * beside a phone-message slip, the paper this CRM replaces (docs/design.md).
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-dvh bg-sheet lg:grid lg:grid-cols-[minmax(0,34rem)_minmax(0,1fr)]">
      <div className="flex min-h-dvh min-w-0 flex-col px-5 pt-4 pb-10 sm:px-10">
        <header className="pb-3">
          <Brand />
        </header>
        <main id="main" className="flex min-w-0 flex-1 flex-col pt-10 sm:pt-16">
          {children}
        </main>
      </div>
      <div aria-hidden="true" className="hidden min-w-0 items-center justify-center bg-pad p-10 lg:flex">
        <div className="w-full max-w-sm overflow-hidden rounded-panel bg-sheet shadow-[0_18px_50px_rgb(31_37_87/0.18)]">
          <p className="bg-slip px-6 py-4 text-xl font-bold text-white">While you were out</p>
          <dl className="divide-y divide-ruling px-6 py-2 text-[0.9375rem]">
            <div className="grid grid-cols-[6rem_1fr] gap-3 py-3">
              <dt className="text-copy">For</dt>
              <dd className="font-semibold">The ProperlyPR sales team</dd>
            </div>
            <div className="grid grid-cols-[6rem_1fr] gap-3 py-3">
              <dt className="text-copy">Of</dt>
              <dd className="font-semibold">Every organization you call</dd>
            </div>
            <div className="grid grid-cols-[6rem_1fr] gap-3 py-3">
              <dt className="text-copy">Message</dt>
              <dd>Your calls, call-backs and follow-ups are waiting, in Eastern time.</dd>
            </div>
            <div className="grid grid-cols-[6rem_1fr] gap-3 py-3">
              <dt className="text-copy">Sign in with</dt>
              <dd className="font-semibold text-slip">@properlypr.com</dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  );
}
