import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { THEME_SCRIPT } from "@/components/workspace/theme";
import "./globals.css";

/**
 * Atkinson Hyperlegible Next (Braille Institute, SIL Open Font License, see
 * fonts/OFL-LICENSE.txt): chosen so names and phone numbers read at a glance
 * mid-call (docs/design.md). Self-hosted, so builds need no network.
 */
const atkinson = localFont({
  src: [
    { path: "./fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2", weight: "200 800", style: "normal" },
    { path: "./fonts/atkinson-hyperlegible-next-latin-ext-wght-normal.woff2", weight: "200 800", style: "normal" },
  ],
  variable: "--font-atkinson",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    template: "%s · ProperlyPR CRM",
    default: "ProperlyPR CRM",
  },
  description: "The ProperlyPR sales team's CRM.",
  // Phones must not turn printed numbers and addresses into tap-to-call or
  // mailto links: a do-not-call lead's details are shown as plain text on
  // purpose (done rules 2 and 5). The app adds its own links where allowed.
  formatDetection: { telephone: false, email: false, address: false },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4f5fa" },
    { media: "(prefers-color-scheme: dark)", color: "#121531" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // data-theme is set before first paint by THEME_SCRIPT (the saved choice,
    // if any), so React must accept the attribute it didn't render.
    <html lang="en" className={atkinson.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
