import type { Metadata } from "next";
import { GoogleConnectedRelay } from "@/components/google/google-connected-relay";

export const metadata: Metadata = {
  title: "Back from Google",
};

/**
 * GET /google-connected?service=gmail|calendar|sheets[&kind=person|live]
 * (unit 3.36): where a Google connect trip started in a popup ends
 * (`popupDonePath`, src/lib/google-popup.ts). Outside the app shell: the
 * popup is about 500 px wide and closes itself at once. Nothing here is
 * read on the server; the relay reads the result cookie in the browser.
 */
export default function GoogleConnectedPage() {
  return (
    <main id="main" className="min-h-dvh bg-sheet px-6 py-10">
      <GoogleConnectedRelay />
    </main>
  );
}
